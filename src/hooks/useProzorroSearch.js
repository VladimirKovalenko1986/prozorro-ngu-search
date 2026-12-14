import { useMemo, useRef, useState } from "react";
import { fetchTenderSearchPage } from "../services/prozorroApi.js";
import { BUYERS } from "../constants/buyers.js";
import { getDkCodePrefix, normalizeDkCode } from "../constants/dk.js";
import { loadDkCatalog } from "../constants/dkCatalog.js";
import { ADD_ROW_ANIMATION_MS, MAX_SEARCH_PAGES, TENDER_REQUEST_DELAY_MS } from "../constants/search.js";
import { STORAGE_KEYS } from "../constants/storage.js";
import { FILTER_COLUMNS, TABLE_COLUMNS } from "../constants/table.js";
import { getDefaultDateFrom, getDefaultDateTo, isDateInPeriod, normalizeDateRange } from "../utils/dateHelpers.js";
import { readStoredChecks, writeStoredChecks } from "../utils/storageChecks.js";
import { normalizeText } from "../utils/text.js";
import { wait } from "../utils/async.js";
import {
  CASE_SEARCH_STATUSES,
  buildCaseProcedureForItem,
  buildCaseProcedureResult,
  getCaseSearchRange,
  getServerCpvCodes,
  isTenderInProgress,
} from "../domain/caseRows.js";
import {
  buildFallbackDetails,
  buildFilterOptions,
  buildLotRow,
  buildProcedureForItem,
  buildProcedureResult,
  fetchFullTenderDetails,
  filterResults,
  filterResultsByContractNumber,
  getProcedureDate,
  getSearchItemProcedureDate,
} from "../domain/prozorroRows.js";

const EMPTY_SEARCH_PROGRESS = {
  buyerCount: 0,
  buyerIndex: 0,
  currentPage: 0,
  found: 0,
  pagesChecked: 0,
  proceduresChecked: 0,
  stage: "idle",
  totalPages: 0,
};

export function useProzorroSearch() {
  const [selectedBuyer, setSelectedBuyer] = useState(BUYERS[0].label);
  const [dateFrom, setDateFrom] = useState(getDefaultDateFrom);
  const [dateTo, setDateTo] = useState(getDefaultDateTo);
  const [results, setResults] = useState([]);
  const [findCase, setFindCase] = useState(false);
  const [resultsAreCase, setResultsAreCase] = useState(false);
  const [searchedDkCodes, setSearchedDkCodes] = useState([]);
  const [status, setStatus] = useState("Готово до пошуку");
  const [loading, setLoading] = useState(false);
  const [checkedProcedures, setCheckedProcedures] = useState(() =>
    readStoredChecks(STORAGE_KEYS.procedures),
  );
  const [checkedLots, setCheckedLots] = useState(() =>
    readStoredChecks(STORAGE_KEYS.lots),
  );
  const [addingProcedureTitle, setAddingProcedureTitle] = useState("");
  const [recentlyAddedProcedureId, setRecentlyAddedProcedureId] = useState("");
  const [searchFinishedMessage, setSearchFinishedMessage] = useState("");
  const [filters, setFilters] = useState({});
  const [contractSearch, setContractSearch] = useState("");
  const [selectedContractNumbers, setSelectedContractNumbers] = useState([]);
  const [dkCode, setDkCode] = useState("");
  const [selectedDkCodes, setSelectedDkCodes] = useState([]);
  const [searchProgress, setSearchProgress] = useState(EMPTY_SEARCH_PROGRESS);
  const searchProgressRef = useRef(EMPTY_SEARCH_PROGRESS);
  const searchControllerRef = useRef(null);
  const cancelRequestedRef = useRef(false);
  const showBuyerColumn = selectedBuyer === "НГУ";
  const tableColumns = useMemo(
    () =>
      TABLE_COLUMNS.filter(
        (column) => column.key !== "buyerUnit" || showBuyerColumn,
      ),
    [showBuyerColumn],
  );
  const filterColumns = useMemo(
    () =>
      FILTER_COLUMNS.filter(
        (column) => column.key !== "buyerUnit" || showBuyerColumn,
      ),
    [showBuyerColumn],
  );
  // Фільтри таблиці та номери договорів стосуються лише звичайного вигляду.
  const filteredBySelects = useMemo(
    () => (resultsAreCase ? results : filterResults(results, filters)),
    [results, filters, resultsAreCase],
  );
  const activeContractSearches = useMemo(() => {
    const selectedValues = selectedContractNumbers.map((item) => item.value);
    const normalizedDraft = normalizeText(contractSearch);

    if (
      !normalizedDraft ||
      selectedContractNumbers.some((item) => item.normalized === normalizedDraft)
    ) {
      return selectedValues;
    }

    return [...selectedValues, contractSearch];
  }, [contractSearch, selectedContractNumbers]);
  const filteredResults = useMemo(
    () =>
      resultsAreCase
        ? filteredBySelects
        : filterResultsByContractNumber(filteredBySelects, activeContractSearches),
    [activeContractSearches, filteredBySelects, resultsAreCase],
  );
  const filterOptions = useMemo(
    () =>
      resultsAreCase
        ? {}
        : filterColumns.reduce(
            (options, column) => ({
              ...options,
              [column.key]: buildFilterOptions(results, column.key),
            }),
            {},
          ),
    [results, filterColumns, resultsAreCase],
  );
  const hasActiveFilters = Object.values(filters).some(
    (values) => values.length > 0,
  );

  function updateSearchProgress(update) {
    const next = typeof update === "function"
      ? update(searchProgressRef.current)
      : { ...searchProgressRef.current, ...update };

    searchProgressRef.current = next;
    setSearchProgress(next);
  }

  function startSearch(buyerCount) {
    const controller = new AbortController();
    const progress = {
      ...EMPTY_SEARCH_PROGRESS,
      buyerCount,
      stage: "running",
    };

    searchControllerRef.current = controller;
    cancelRequestedRef.current = false;
    searchProgressRef.current = progress;
    setSearchProgress(progress);
    setLoading(true);

    return controller;
  }

  function handleStopSearch() {
    if (!loading || !searchControllerRef.current) return;

    cancelRequestedRef.current = true;
    setStatus("Зупиняю пошук...");
    searchControllerRef.current.abort();
  }

  function handleSearchError(error, foundCount) {
    if (cancelRequestedRef.current) {
      const progress = searchProgressRef.current;

      updateSearchProgress({ found: foundCount, stage: "stopped" });
      setStatus(
        `Пошук зупинено. Перевірено сторінок: ${progress.pagesChecked}, процедур: ${progress.proceduresChecked}.`,
      );
      setSearchFinishedMessage(
        `Пошук зупинено. Збережено знайдені результати: ${foundCount}.`,
      );
      return;
    }

    updateSearchProgress({ found: foundCount, stage: "error" });
    setStatus(`Помилка: ${error.message}`);
    setSearchFinishedMessage("");
  }

  function toggleFilterValue(key, value) {
    setFilters((current) => ({
      ...current,
      [key]: current[key]?.includes(value)
        ? current[key].filter((item) => item !== value)
        : [...(current[key] || []), value],
    }));
  }

  function clearFilters() {
    setFilters({});
    setContractSearch("");
  }

  function normalizeContractNumber(value = "") {
    return value.trim().replace(/\s+/g, " ");
  }

  function getActiveContractNumbers() {
    const draft = normalizeContractNumber(contractSearch);
    const normalizedDraft = normalizeText(draft);

    if (
      !normalizedDraft ||
      selectedContractNumbers.some((item) => item.normalized === normalizedDraft)
    ) {
      return selectedContractNumbers;
    }

    return [...selectedContractNumbers, { value: draft, normalized: normalizedDraft }];
  }

  function addContractNumber(value) {
    const contractNumber = normalizeContractNumber(value);
    const normalized = normalizeText(contractNumber);

    if (!normalized) return false;

    setSelectedContractNumbers((current) =>
      current.some((item) => item.normalized === normalized)
        ? current
        : [...current, { value: contractNumber, normalized }],
    );
    setContractSearch("");
    return true;
  }

  function removeContractNumber(normalized) {
    setSelectedContractNumbers((current) =>
      current.filter((item) => item.normalized !== normalized),
    );
  }

  function clearContractNumbers() {
    setSelectedContractNumbers([]);
    setContractSearch("");
  }

  function getActiveDkCodes() {
    return selectedDkCodes;
  }

  function addDkCode(option) {
    const code = normalizeDkCode(option?.code);
    const label = option?.label?.trim();

    if (!code || !label) return false;

    setSelectedDkCodes((current) =>
      current.some((item) => item.code === code)
        ? current
        : [...current, { code, label }],
    );
    setDkCode("");
    return true;
  }

  function removeDkCode(code) {
    setSelectedDkCodes((current) => current.filter((item) => item.code !== code));
  }

  function clearDkCodes() {
    setSelectedDkCodes([]);
    setDkCode("");
  }

  function getDkRowMatcher(row) {
    const activeDkCodes = getActiveDkCodes();

    if (activeDkCodes.length === 0) return true;

    return activeDkCodes.some(({ code }) => {
      const prefix = getDkCodePrefix(code);

      return row.classificationIds?.some((code) => code.startsWith(prefix));
    });
  }

  function hasInvalidDkCode() {
    if (!dkCode.trim()) return false;

    setStatus("Оберіть код ДК зі списку підказок");
    setSearchFinishedMessage("");
    return true;
  }

  function handleBuyerChange(value) {
    setSelectedBuyer(value);

    if (value !== "НГУ") {
      setFilters((current) => {
        if (!current.buyerUnit?.length) return current;

        const next = { ...current };
        delete next.buyerUnit;

        return next;
      });
    }
  }

  function handleStorageImport({ procedures, lots }) {
    writeStoredChecks(STORAGE_KEYS.procedures, procedures);
    writeStoredChecks(STORAGE_KEYS.lots, lots);
    setCheckedProcedures(procedures);
    setCheckedLots(lots);
    setStatus("Готово. Прогрес з файлу імпортовано.");
  }

  function toggleProcedureChecked(procedureId) {
    setCheckedProcedures((current) => {
      const next = { ...current };

      if (next[procedureId]) {
        delete next[procedureId];
      } else {
        next[procedureId] = true;
      }

      writeStoredChecks(STORAGE_KEYS.procedures, next);

      return next;
    });
  }

  function toggleLotChecked(lotId) {
    setCheckedLots((current) => {
      const next = { ...current };

      if (next[lotId]) {
        delete next[lotId];
      } else {
        next[lotId] = true;
      }

      writeStoredChecks(STORAGE_KEYS.lots, next);

      return next;
    });
  }

  async function handleSearch(event) {
    event.preventDefault();

    const buyer = BUYERS.find((item) => item.label === selectedBuyer);
    const isCaseSearch = findCase;
    const searchRange = isCaseSearch
      ? getCaseSearchRange()
      : normalizeDateRange(dateFrom, dateTo);

    if (hasInvalidDkCode()) return;

    const activeDkCodes = getActiveDkCodes();

    if (!buyer?.edrpous?.length) {
      setStatus("Для цього замовника ще не додано ЄДРПОУ");
      setResults([]);
      setSearchFinishedMessage("");
      return;
    }

    // КЕС шукає всіх замовників одним запитом: сервер сам об'єднує їхні процедури.
    const searchGroups = isCaseSearch
      ? [buyer.edrpous]
      : buyer.edrpous.map((edrpou) => [edrpou]);
    const controller = startSearch(searchGroups.length);
    const { signal } = controller;
    setResults([]);
    setResultsAreCase(isCaseSearch);
    setSearchedDkCodes(activeDkCodes);
    setAddingProcedureTitle("");
    setRecentlyAddedProcedureId("");
    setSearchFinishedMessage("");

    const found = [];
    const foundTenderIds = new Set();

    try {
      let cpvCodes = [];

      // Без довідника просто шукаємо без серверного фільтра коду: локальний фільтр лишається.
      if (isCaseSearch && activeDkCodes.length > 0) {
        try {
          cpvCodes = getServerCpvCodes(activeDkCodes, await loadDkCatalog());
        } catch {
          cpvCodes = [];
        }
      }

      for (const [groupIndex, group] of searchGroups.entries()) {
        const groupLabel = group.length > 1
          ? `Усі ЄДРПОУ (${group.length})`
          : `ЄДРПОУ ${groupIndex + 1} з ${searchGroups.length}: ${group[0]}`;
        let page = 1;
        let totalPages = 1;

        while (page <= totalPages && page <= MAX_SEARCH_PAGES) {
          const json = await fetchTenderSearchPage({
            cpvCodes,
            edrpous: group,
            page,
            signal,
            statuses: isCaseSearch ? CASE_SEARCH_STATUSES : [],
          });
          const rows = json.data || [];
          const edrpouTotal = json.total || rows.length;
          const pageProcedureDates = rows
            .map((item) => getSearchItemProcedureDate(item))
            .filter(Boolean);

          totalPages = Math.max(1, Math.ceil(edrpouTotal / (json.per_page || 20)));

          updateSearchProgress({
            buyerIndex: groupIndex + 1,
            currentPage: page,
            totalPages,
          });

          setStatus(
            `${groupLabel}. Перевіряю сторінку ${page} з ${totalPages}. Уже показано: ${found.length}`,
          );

          if (
            pageProcedureDates.length === rows.length &&
            pageProcedureDates.every((procedureDate) => procedureDate < searchRange.dateFrom)
          ) {
            updateSearchProgress((current) => ({
              ...current,
              pagesChecked: current.pagesChecked + 1,
            }));
            break;
          }

          for (const [itemIndex, item] of rows.entries()) {
            if (foundTenderIds.has(item.tenderID)) {
              continue;
            }

            updateSearchProgress((current) => ({
              ...current,
              proceduresChecked: current.proceduresChecked + 1,
            }));

            const itemProcedureDate = getSearchItemProcedureDate(item);

            if (
              itemProcedureDate &&
              !isDateInPeriod(itemProcedureDate, searchRange.dateFrom, searchRange.dateTo)
            ) {
              continue;
            }

            // Закриті процедури відсікаємо за статусом зі списку, не завантажуючи деталі.
            if (isCaseSearch && !isTenderInProgress(item.status)) {
              continue;
            }

            setStatus(
              `${groupLabel}. Обробляю процедуру ${itemIndex + 1} з ${rows.length}. Уже показано: ${found.length}`,
            );

            let procedureResult;

            try {
              const details = await fetchFullTenderDetails(item, signal);
              const procedureDate = getProcedureDate(details, item);

              if (!isDateInPeriod(procedureDate, searchRange.dateFrom, searchRange.dateTo)) {
                await wait(TENDER_REQUEST_DELAY_MS, signal);
                continue;
              }

              procedureResult = isCaseSearch
                ? await buildCaseProcedureForItem(item, getDkRowMatcher, details, signal)
                : await buildProcedureForItem(item, getDkRowMatcher, details, signal);
            } catch (error) {
              if (signal.aborted) throw error;

              const fallbackDetails = buildFallbackDetails(item);

              if (isCaseSearch) {
                procedureResult = buildCaseProcedureResult(
                  fallbackDetails,
                  item,
                  getDkRowMatcher,
                );
              } else {
                const fallbackRows = buildLotRow(
                  fallbackDetails,
                  null,
                  0,
                  1,
                  null,
                  null,
                  null,
                ).filter(getDkRowMatcher);

                if (fallbackRows.length === 0) {
                  continue;
                }

                procedureResult = buildProcedureResult(
                  fallbackDetails,
                  item,
                  fallbackRows,
                );
              }
            }

            if (!procedureResult) {
              continue;
            }

            foundTenderIds.add(procedureResult.tenderID);
            found.push(procedureResult);
            setAddingProcedureTitle(procedureResult.title);
            await wait(ADD_ROW_ANIMATION_MS, signal);
            setRecentlyAddedProcedureId(procedureResult.id);
            setResults([...found]);
            setAddingProcedureTitle("");
            updateSearchProgress({ found: found.length });

            await wait(TENDER_REQUEST_DELAY_MS, signal);
          }

          updateSearchProgress((current) => ({
            ...current,
            pagesChecked: current.pagesChecked + 1,
          }));

          if (
            pageProcedureDates.length === rows.length &&
            pageProcedureDates[pageProcedureDates.length - 1] < searchRange.dateFrom
          ) {
            break;
          }

          page += 1;
        }
      }

      setStatus(
        isCaseSearch
          ? `Готово. КЕС: процедур у процесі без договорів ${found.length}. Період: весь ${searchRange.year} рік${activeDkCodes.length ? `. ДК-кодів: ${activeDkCodes.length}` : ""}`
          : `Готово. Показано процедур: ${found.length}. Перевірено за датою оприлюднення ${searchRange.dateFrom} - ${searchRange.dateTo}${activeDkCodes.length ? `. ДК-кодів: ${activeDkCodes.length}` : ""}`,
      );
      setSearchFinishedMessage(
        `Пошук завершено. Усе знайдено: ${found.length} процедур.`,
      );
      updateSearchProgress({ found: found.length, stage: "completed" });
    } catch (error) {
      handleSearchError(error, found.length);
    } finally {
      setLoading(false);
      setAddingProcedureTitle("");
      if (searchControllerRef.current === controller) {
        searchControllerRef.current = null;
      }
    }
  }

  async function handleContractRemoteSearch() {
    const buyer = BUYERS.find((item) => item.label === selectedBuyer);
    const searchRange = normalizeDateRange(dateFrom, dateTo);

    if (hasInvalidDkCode()) return;

    const activeContractNumbers = getActiveContractNumbers();

    if (activeContractNumbers.length === 0) {
      setStatus("Введіть номер договору або його частину");
      return;
    }

    if (activeContractNumbers.length > selectedContractNumbers.length) {
      setSelectedContractNumbers(activeContractNumbers);
      setContractSearch("");
    }

    const contractQueries = activeContractNumbers.map((item) => item.normalized);

    if (!buyer?.edrpous?.length) {
      setStatus("Для цього замовника ще не додано ЄДРПОУ");
      setResults([]);
      setSearchFinishedMessage("");
      return;
    }

    const controller = startSearch(buyer.edrpous.length);
    const { signal } = controller;
    setResults([]);
    setResultsAreCase(false);
    setFilters({});
    setAddingProcedureTitle("");
    setRecentlyAddedProcedureId("");
    setSearchFinishedMessage("");

    const found = [];
    const foundTenderIds = new Set();

    try {
      for (const [edrpouIndex, edrpou] of buyer.edrpous.entries()) {
        let page = 1;
        let totalPages = 1;

        while (page <= totalPages && page <= MAX_SEARCH_PAGES) {
          const json = await fetchTenderSearchPage({ edrpou, page, signal });
          const rows = json.data || [];
          const edrpouTotal = json.total || rows.length;
          const pageProcedureDates = rows
            .map((item) => getSearchItemProcedureDate(item))
            .filter(Boolean);

          totalPages = Math.max(1, Math.ceil(edrpouTotal / (json.per_page || 20)));
          updateSearchProgress({
            buyerIndex: edrpouIndex + 1,
            currentPage: page,
            totalPages,
          });
          setStatus(
            `Пошук договорів (${contractQueries.length}). ЄДРПОУ ${edrpouIndex + 1} з ${buyer.edrpous.length}: ${edrpou}. Сторінка ${page} з ${totalPages}. Знайдено: ${found.length}`,
          );

          if (
            pageProcedureDates.length === rows.length &&
            pageProcedureDates.every((procedureDate) => procedureDate < searchRange.dateFrom)
          ) {
            updateSearchProgress((current) => ({
              ...current,
              pagesChecked: current.pagesChecked + 1,
            }));
            break;
          }

          for (const [itemIndex, item] of rows.entries()) {
            if (foundTenderIds.has(item.tenderID)) {
              continue;
            }

            updateSearchProgress((current) => ({
              ...current,
              proceduresChecked: current.proceduresChecked + 1,
            }));

            const itemProcedureDate = getSearchItemProcedureDate(item);

            if (
              itemProcedureDate &&
              !isDateInPeriod(itemProcedureDate, searchRange.dateFrom, searchRange.dateTo)
            ) {
              continue;
            }

            setStatus(
              `Пошук договорів (${contractQueries.length}). Перевіряю процедуру ${itemIndex + 1} з ${rows.length}. Знайдено: ${found.length}`,
            );

            try {
              const details = await fetchFullTenderDetails(item, signal);
              const procedureDate = getProcedureDate(details, item);

              if (!isDateInPeriod(procedureDate, searchRange.dateFrom, searchRange.dateTo)) {
                await wait(TENDER_REQUEST_DELAY_MS, signal);
                continue;
              }

              const procedureResult = await buildProcedureForItem(
                item,
                (row) =>
                  contractQueries.some((query) =>
                    normalizeText(row.contractNumber).includes(query),
                  ) &&
                  getDkRowMatcher(row),
                details,
                signal,
              );

              if (!procedureResult) {
                await wait(TENDER_REQUEST_DELAY_MS, signal);
                continue;
              }

              setAddingProcedureTitle(procedureResult.title);
              await wait(ADD_ROW_ANIMATION_MS, signal);

              foundTenderIds.add(procedureResult.tenderID);
              found.push(procedureResult);
              setRecentlyAddedProcedureId(procedureResult.id);
              setResults([...found]);
              setAddingProcedureTitle("");
              updateSearchProgress({ found: found.length });
            } catch (error) {
              if (signal.aborted) throw error;

              setStatus(
                `Пошук договору "${contractSearch}". Prozorro не відповів по ${item.tenderID || "процедурі"}. Продовжую.`,
              );
            }

            await wait(TENDER_REQUEST_DELAY_MS, signal);
          }

          updateSearchProgress((current) => ({
            ...current,
            pagesChecked: current.pagesChecked + 1,
          }));

          if (
            pageProcedureDates.length === rows.length &&
            pageProcedureDates[pageProcedureDates.length - 1] < searchRange.dateFrom
          ) {
            break;
          }

          page += 1;
        }
      }

      setStatus(
        `Готово. За номерами договорів (${contractQueries.length}) знайдено: ${found.length} процедур.`,
      );
      setSearchFinishedMessage(
        `Пошук договорів завершено. Знайдено: ${found.length} процедур.`,
      );
      updateSearchProgress({ found: found.length, stage: "completed" });
    } catch (error) {
      handleSearchError(error, found.length);
    } finally {
      setLoading(false);
      setAddingProcedureTitle("");
      if (searchControllerRef.current === controller) {
        searchControllerRef.current = null;
      }
    }
  }

  return {
    addingProcedureTitle,
    addContractNumber,
    checkedLots,
    checkedProcedures,
    addDkCode,
    clearDkCodes,
    clearContractNumbers,
    clearFilters,
    contractSearch,
    dateFrom,
    dateTo,
    dkCode,
    filterOptions,
    filteredResults,
    filters,
    findCase,
    handleBuyerChange,
    handleContractRemoteSearch,
    handleSearch,
    handleStopSearch,
    handleStorageImport,
    hasActiveFilters,
    loading,
    recentlyAddedProcedureId,
    results,
    resultsAreCase,
    searchedDkCodes,
    removeDkCode,
    removeContractNumber,
    searchFinishedMessage,
    searchProgress,
    selectedBuyer,
    selectedContractNumbers,
    selectedDkCodes,
    setContractSearch,
    setDateFrom,
    setDateTo,
    setDkCode,
    setFindCase,
    showBuyerColumn,
    status,
    tableColumns,
    toggleFilterValue,
    toggleLotChecked,
    toggleProcedureChecked,
  };
}
