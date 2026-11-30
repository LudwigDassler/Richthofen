import * as XLSX from 'xlsx';
import {
  isLikely1CDatabaseExport,
  normalize1CDatabaseExport,
  normalizeAccountCode1C,
  normalizeDateISO,
  parseRussianNumber,
} from '@/lib/import1c/json1CSyncNormalizer';
import {
  attachVirtualStateStep00ToOperations,
  BatchSequentialContext,
  bindAndGenerateOperation,
  RawDraftOperationInput,
  recalculateOperationsChronologically,
} from '@/lib/engine/postingEngine';
import {
  advanceVirtual1CStateWithOperation,
  createInitialVirtual1CState,
  extractFinancialNotesFromText1C,
  extractRecurringContractTerms1C,
} from '@/lib/engine/virtual1CState';
import {
  cleanNomenclatureName1C,
  ExplicitCorrespondenceHint1C,
  extractCharterCapitalInfo1C,
  extractCounterpartyFromText1C,
  extractEmployeeTaxDeductions1C,
  extractExplicitCorrespondencesFromText1C,
  extractPersonFioFromText1C,
  extractUsefulLifeMonths1C,
  normalizeEmployeeOrFounderName1C,
} from '@/lib/engine/entityNormalizer1C';
import { resolveBankInfoByBik } from '@/lib/egrul/egrulLookup';
import {
  BatchImportCompletenessStats,
  Database1CSnapshot,
  DEFAULT_REPORTING_YEAR,
  DEFAULT_SBERBANK_BIK,
  DEFAULT_SBERBANK_CORR,
  DEFAULT_SBERBANK_NAME,
  ParsedFinancialNoteItem1C,
  QueuedOperation,
  SkippedExcelRowReason,
} from '@/types/accounting';
import {
  AiRawBatchRowInput,
  buildRollingContextFromVirtualState,
  ParsedOperationIntent,
} from '@/types/semanticIntent';
import {
  AiBatchFetchFunction,
  AiBatchProgressState1C,
  DEFAULT_AI_BATCH_CHUNK_SIZE,
  ParserMode1C,
  PreferredLlmProvider1C,
  requestAiSemanticChunk,
} from '@/lib/ai/aiBatchClient';
import { applyParsedIntentToDraft } from '@/lib/engine/semanticIntentAdapter';

export interface BatchImportFileInput {
  name: string;
  buffer: ArrayBuffer;
}

export interface BatchImportOptions {
  reportingYear?: number;
  priorOperations?: QueuedOperation[];
}

export interface AsyncBatchImportOptions extends BatchImportOptions {
  parserMode?: ParserMode1C;
  preferredLlmProvider?: PreferredLlmProvider1C;
  aiChunkSize?: number;
  onAiBatchProgress?: (progress: AiBatchProgressState1C) => void;
  fetchImpl?: AiBatchFetchFunction;
}

export interface BatchImportResult {
  updatedDb1C: Database1CSnapshot | null;
  operations: QueuedOperation[];
  fileSummaries: Array<{
    fileName: string;
    kind: '1c_db_json' | 'operations';
    parsedCount: number;
    duplicatesCount: number;
    notes?: string;
  }>;
  completenessStats: BatchImportCompletenessStats;
  errors: string[];
  usedAiParser?: boolean;
  aiFallbackTriggered?: boolean;
  aiFallbackReason?: string;
  aiWarnings?: string[];
}

export function decodeSmartText(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (utf8.includes('\uFFFD') || /Кодировка\s*=\s*Windows/i.test(utf8)) {
    try {
      const win1251 = new TextDecoder('windows-1251', { fatal: false }).decode(bytes);
      if (/[А-Яа-яЁё]/.test(win1251)) {
        return win1251.replace(/^\uFEFF/, '');
      }
    } catch {
      // Fallback to utf8
    }
  }
  return utf8.replace(/^\uFEFF/, '');
}

const RU_MONTHS_MAP: Array<{ re: RegExp; month: number }> = [
  { re: /^янв/i, month: 1 },
  { re: /^фев/i, month: 2 },
  { re: /^мар/i, month: 3 },
  { re: /^апр/i, month: 4 },
  { re: /^ма[йя]/i, month: 5 },
  { re: /^июн/i, month: 6 },
  { re: /^июл/i, month: 7 },
  { re: /^авг/i, month: 8 },
  { re: /^сен/i, month: 9 },
  { re: /^окт/i, month: 10 },
  { re: /^ноя/i, month: 11 },
  { re: /^дек/i, month: 12 },
];

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function buildSafeIsoDate(year: number, month: number, day: number): string {
  if (month < 1 || month > 12 || day < 1 || day > 31) return '';
  const maxDaysInMonth = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ][month - 1];
  const clampedDay = Math.min(day, maxDaysInMonth);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(
    clampedDay
  ).padStart(2, '0')}`;
}

/**
 * Strictly normalizes any Excel date (Date object, Excel serial number, "01.04.2020",
 * "2024-04-02", "02.04", "1 апр", "15 мая 2020 г.") into the target `reportingYear` (default 2026),
 * preserving day and month so stray 2020/2024 template years never leak into postings.
 */
export function normalizeOperationDateToReportingYear(
  raw: unknown,
  reportingYear: number = DEFAULT_REPORTING_YEAR
): string {
  const targetYear =
    reportingYear >= 1990 && reportingYear <= 2100 ? reportingYear : DEFAULT_REPORTING_YEAR;

  if (raw === null || raw === undefined) return '';

  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    // Shift by +4h if near UTC midnight previous day from local timezone offset
    const adjusted =
      raw.getUTCHours() >= 20 ? new Date(raw.getTime() + 4 * 3600 * 1000) : raw;
    return buildSafeIsoDate(
      targetYear,
      adjusted.getUTCMonth() + 1,
      adjusted.getUTCDate()
    );
  }

  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Excel serial date range (~1954 to ~2091)
    if (raw >= 20000 && raw <= 70000) {
      const parsed = XLSX.SSF.parse_date_code(raw);
      if (parsed && parsed.m >= 1 && parsed.m <= 12 && parsed.d >= 1 && parsed.d <= 31) {
        return buildSafeIsoDate(targetYear, parsed.m, parsed.d);
      }
    }
    return '';
  }

  const s = String(raw).trim();
  if (!s) return '';

  // Pure numeric string representing Excel serial date
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (num >= 20000 && num <= 70000) {
      const parsed = XLSX.SSF.parse_date_code(num);
      if (parsed && parsed.m >= 1 && parsed.d >= 1) {
        return buildSafeIsoDate(targetYear, parsed.m, parsed.d);
      }
    }
  }

  // ISO YYYY-MM-DD (or YYYY/MM/DD)
  const isoMatch = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (isoMatch) {
    return buildSafeIsoDate(targetYear, Number(isoMatch[2]), Number(isoMatch[3]));
  }

  // DD.MM.YYYY or DD/MM/YY
  const dmyMatch = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})(?:\s*г\.?)?$/i);
  if (dmyMatch) {
    return buildSafeIsoDate(targetYear, Number(dmyMatch[2]), Number(dmyMatch[1]));
  }

  // DD.MM or D/M without year (e.g. "01.04", "2.04")
  const dmOnlyMatch = s.match(/^(\d{1,2})[./](\d{1,2})$/);
  if (dmOnlyMatch) {
    const d = Number(dmOnlyMatch[1]);
    const m = Number(dmOnlyMatch[2]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return buildSafeIsoDate(targetYear, m, d);
    }
  }

  // Russian textual month: "1 апр", "02 апреля", "15 мая 2020 г.", "апр 1"
  const ruDayFirst = s.match(
    /^(\d{1,2})\s*[-.\s]?\s*([А-Яа-яЁё]{3,10})\.?(?:\s+\d{2,4}(?:\s*г\.?)?)?$/u
  );
  if (ruDayFirst) {
    const day = Number(ruDayFirst[1]);
    const word = ruDayFirst[2];
    const foundMonth = RU_MONTHS_MAP.find((m) => m.re.test(word));
    if (foundMonth) {
      return buildSafeIsoDate(targetYear, foundMonth.month, day);
    }
  }

  // US/Excel formatted M/D/YY from sheet_to_json string fallback if unambiguous or standard
  const fallbackIso = normalizeDateISO(s);
  if (fallbackIso) {
    const parts = fallbackIso.split('-');
    if (parts.length === 3) {
      return buildSafeIsoDate(targetYear, Number(parts[1]), Number(parts[2]));
    }
  }

  return '';
}

function inferDefaultMonthStartFromContext(
  sheetName: string,
  fileName: string,
  headerTexts: string[],
  reportingYear: number
): string {
  const combined = `${sheetName} ${fileName} ${headerTexts.join(' ')}`.toLowerCase();
  for (const item of RU_MONTHS_MAP) {
    const tokens = combined.match(/[а-яё]+/giu) ?? [];
    if (tokens.some((tok) => item.re.test(tok))) {
      return buildSafeIsoDate(reportingYear, item.month, 1);
    }
  }
  if (/1\s*кв|i\s*кв/i.test(combined)) return buildSafeIsoDate(reportingYear, 1, 1);
  if (/2\s*кв|ii\s*кв/i.test(combined)) return buildSafeIsoDate(reportingYear, 4, 1);
  if (/3\s*кв|iii\s*кв/i.test(combined)) return buildSafeIsoDate(reportingYear, 7, 1);
  if (/4\s*кв|iv\s*кв/i.test(combined)) return buildSafeIsoDate(reportingYear, 10, 1);
  return '';
}

export interface ExtractedFreeTextRequisites {
  inn: string;
  kpp: string;
  bankAccount: string;
  corrAccount: string;
  bik: string;
  bankName: string;
  counterparty: string;
  contractNumber: string;
  contractDate: string;
  docNumber: string;
  quantity?: number;
  unitPrice?: number;
  nomenclatureHint?: string;
  employeeHint?: string;
  employeePositionHint?: string;
  monthlySalaryHint?: number;
  employeeChildCountHint?: number;
  employeeIsSingleParentHint?: boolean;
  employeePropertyDeductionHint?: number;
  founderSharesHint?: Array<{
    founderName: string;
    sharePercent?: number;
    amount: number;
  }>;
  orderTotalAmountHint?: number;
  usefulLifeMonthsHint?: number;
  productionObjectHint?: string;
  alimonyRecipientHint?: string;
  alimonyRatePercentHint?: number;
  alimonyShareLabelHint?: string;
  alimonyFixedAmountHint?: number;
  writStartDateHint?: string;
  hireStartDateHint?: string;
  financialNotesSummaryHint?: string;
  financialNotesListHint?: ParsedFinancialNoteItem1C[];
  periodicPaymentAmountHint?: number;
  interestRatePercentHint?: number;
  multiSumTotal?: number;
  multiSumNote?: string;
  explicitCorrespondences?: ExplicitCorrespondenceHint1C[];
}

export function scrubNonMonetaryNumbersForInlineSum(text: string): string {
  return (text ?? '')
    .replace(/\b\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?\b/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d{10,12}\s*\/\s*\d{9}\b/g, ' ')
    .replace(
      /(?:инн|кпп|огрн|огрнип|окпо|октмо|кбк|бик|р\/сч?|к\/сч?|л\/сч?|расч[её]тн\p{L}*\s+сч[её]т|корр?(?:еспондентск\p{L}*)?\s+сч[её]т|казначейск\p{L}*\s+сч[её]т)[\s.:№#-]*\d{8,24}\b/giu,
      ' '
    )
    .replace(
      /(?:ми\s*фнс(?:\s+россии)?|ифнс|уфнс|уведомлени\p{L}*|дог(?:овор\p{L}*)?|сч[её]т(?:-фактур\p{L}*)?|п\/п|плат[её]жн\p{L}*\s+поручен\p{L}*|накладн\p{L}*|торг-12|акт\p{L}*|исп(?:олнительн\p{L}*)?\s+лист\p{L}*)(?:\s*№[\s.:#-]*|[\s.:#-]+(?!\d{1,3}(?:[\s\u00A0]\d{3})*(?:[.,]\d{1,2})?\s*(?:₽|руб|р\.|тыс\.)))[А-Яа-яA-Za-z0-9/_-]{1,24}/giu,
      ' '
    )
    .replace(/№\s*[А-Яа-яA-Za-z0-9/_-]+/gu, ' ')
    // Brand/grade/counterparty codes like СП-171, М150, М-200, А-500, ПВХ-3
    .replace(/[А-Яа-яЁёA-Za-z]{1,6}-\d{1,6}\b/gu, ' ')
    .replace(/\b[А-ЯЁA-Z]{1,3}\d{2,5}\b/gu, ' ')
    .replace(/(?:не\s+)?превышающ\p{L}*\s+\d[\d\s\u00A0]*(?:[.,]\d+)?\s*(?:₽|руб\.?|р\.?)/giu, ' ')
    .replace(/(?:дебет|кредит|д-?т|к-?т|(?<=[\s(])д|(?<=[\s,;])к)\s*\d{2}(?:\.[0-9А-ЯЁA-Z]{1,3}){0,2}/giu, ' ')
    // Mask quantities and durations ("2 компл.", "133 шт.", "28 мес.", "5 лет", "400 м", "50 л")
    .replace(
      /\b\d+(?:[.,]\d+)?\s*(?:тыс\.?\s*шт\.?|шт\.?|ед\.?|компл\.?|уп(?:ак)?\.?|рул\.?|пач\p{L}*\.?|меш\p{L}*\.?|бан\p{L}*\.?|п\.?\s*м\.?|кв\.?\s*м\.?|куб\.?\s*м\.?|м2|м3|кг|тонн\p{L}*|л(?=$|[\s.,;/)])|м(?=$|[\s.,;/)])|мес\p{L}*\.?|лет|год\p{L}*|дн\p{L}*)/giu,
      ' '
    )
    // Mask percentages ("13%", "20 %", "80%")
    .replace(/\d+(?:[.,]\d+)?\s*%/g, ' ')
    // Hard guard: strip unspaced 9..20 digit codes (KPP 9, BIK 9, INN 10/12, OGRN 13/15, r/s & k/s 20) unless followed by currency unit
    .replace(/\b\d{9,20}\b(?!\s*(?:₽|руб\.?|р\.|тыс\.?))/giu, ' ');
}

/**
 * Hard sanity guard against accepting INN/KPP/BIK/OGRN/bank accounts as rubles:
 * Without an explicit currency marker ("руб", "₽", "р.", "тыс."), an unspaced integer of 9+ digits is NEVER a monetary sum.
 */
export function extractSafeInlineMonetaryAmount(text: string): number {
  if (!text) return 0;
  const scrubbed = scrubNonMonetaryNumbersForInlineSum(text);

  // 1. Explicit currency marker ("120 000 руб.", "45000 ₽", "15 000 р.")
  const currencyMatch = scrubbed.match(
    /(\d{1,3}(?:[\s\u00A0]\d{3})+(?:[.,]\d{1,2})?|\b\d{3,11}(?:[.,]\d{1,2})?\b)\s*(?:₽|руб\p{L}*\.?|р\.(?=$|\s|[,;)]))/iu
  );
  if (currencyMatch && currencyMatch[1]) {
    const rawTok = currencyMatch[1].trim();
    const val = parseRussianNumber(rawTok);
    if (val > 0) return val;
  }

  // 2. Explicit sum introducer ("на сумму 2 320 000", "в сумме 150 000", "стоимостью 85 000")
  const introMatch = scrubbed.match(
    /(?:на\s+сумму|в\s+сумме|в\s+размере|стоимостью|сумма\s+составляет|всего\s+на\s+сумму)[\s:=—-]*(\d{1,3}(?:[\s\u00A0]\d{3})+(?:[.,]\d{1,2})?|\b\d{3,8}(?:[.,]\d{1,2})?\b)/iu
  );
  if (introMatch && introMatch[1]) {
    const rawTok = introMatch[1].trim();
    // Hard sanity guard: unspaced integer of 9+ digits without currency marker is forbidden
    if (/^\d{9,}$/.test(rawTok.replace(/\s+/g, '')) && !/[\s\u00A0.,]/.test(rawTok)) {
      return 0;
    }
    const val = parseRussianNumber(rawTok);
    if (val > 0) return val;
  }

  return 0;
}

export function isPureHrOrPolicyOrWritNoAmountText(text: string): boolean {
  const clean = (text ?? '').toLowerCase().replace(/ё/g, 'е');
  const isCommercialPenaltyOrClaim =
    /неуй?стойк|штраф|пен[ия]|по\s+дог|в\s+адрес\s+(?:ооо|ао|пао|зао|ип)|по\s+иску\s+(?:ооо|ао|пао|зао|ип)/iu.test(
      clean
    );
  if (
    !isCommercialPenaltyOrClaim &&
    /принят\p{L}*\s+на\s+работу|прием\s+на\s+работу|оформлен\p{L}*\s+в\s+штат|переведен\p{L}*\s+на\s+должност|кадров\p{L}*\s+перевод|уведомлени\p{L}*.*(?:имущественн\p{L}*|налогов\p{L}*)\s+вычет|поступил\p{L}*\s+исполнительн\p{L}*\s+лист|исполнительн\p{L}*\s+лист.*(?:в\s+пользу|удержан|алимент)/iu.test(
      clean
    ) &&
    !/перечислен|выплачен|уплачен|списан.*алимент/iu.test(clean)
  ) {
    return true;
  }
  if (
    /(?:утвержден|принят|установлен|издан)\p{L}*.*(?:учетн\p{L}*\s+политик|лимит\s+(?:остатка\s+)?касс|штатн\p{L}*\s+расписан|приказ\s+об\s+учетн)|выдана\s+доверенность|(?:отрази|отраж[её]н)\p{L}*\s+незавер[шщ][её]нн\p{L}*\s+производств|инвентаризаци\p{L}*\s+нзп/iu.test(
      clean
    )
  ) {
    return true;
  }
  return false;
}

export function isNonPostingManagementOrPolicyText(text: string): boolean {
  const clean = (text ?? '').toLowerCase().replace(/ё/g, 'е');
  if (isPureHrOrPolicyOrWritNoAmountText(clean)) {
    return true;
  }
  if (
    /(?:утвержден|принят|установлен|издан)\p{L}*.*(?:учетн\p{L}*\s+политик|лимит\s+(?:остатка\s+)?касс|штатн\p{L}*\s+расписан|приказ\s+об\s+учетн)|выдана\s+доверенность|(?:отрази|отраж[её]н)\p{L}*\s+незавер[шщ][её]нн\p{L}*\s+производств|инвентаризаци\p{L}*\s+нзп/iu.test(
      clean
    )
  ) {
    return true;
  }
  if (
    /(?:сформировать|сформирован\p{L}*)\s+(?:осв|оборотно-сальдов|бухгалтерск\p{L}*\s+отчетност)|закрыть\s+период/iu.test(
      clean
    ) &&
    !/результат\p{L}*\s+за\s+месяц|закрытие\s+(?:месяца|счет)/iu.test(clean)
  ) {
    return true;
  }
  if (
    /(?:заключен|подписан|пролонгирован)\p{L}*\s+договор|(?:выставлен|выписан|выписал|получен|поступил)\p{L}*\s+счет(?!-фактур)/iu.test(
      clean
    ) &&
    !/оплачен|перечислен|списан\p{L}*\s+с\s+р\/с|(?:получен|поступил)\p{L}*.*(?:\d+\s*%\s*)?(?:товар|материал|оборудован|деньг|денежн|аванс|предоплат|оплат)|оказан\p{L}*\s+услуг|выполнен\p{L}*\s+работ|(?<=^|[^\p{L}])акт(?=$|[^\p{L}])|товарн\p{L}*\s+накладн|торг-12|(?:^|[^\p{L}])упд(?=$|[^\p{L}])/iu.test(
      clean
    )
  ) {
    return true;
  }
  return false;
}

const DATIVE_ROLE_TO_NOMINATIVE: Array<{ re: RegExp; label: string }> = [
  { re: /^каменщику$/iu, label: 'Каменщик' },
  { re: /^сварщику$/iu, label: 'Сварщик' },
  { re: /^монтажнику$/iu, label: 'Монтажник' },
  { re: /^слесарю$/iu, label: 'Слесарь' },
  { re: /^токарю$/iu, label: 'Токарь' },
  { re: /^электрику$/iu, label: 'Электрик' },
  { re: /^мастеру$/iu, label: 'Мастер' },
  { re: /^прорабу$/iu, label: 'Прораб' },
  { re: /^водителю$/iu, label: 'Водитель' },
  { re: /^кладовщику$/iu, label: 'Кладовщик' },
  { re: /^маляру$/iu, label: 'Маляр' },
  { re: /^штукатуру$/iu, label: 'Штукатур' },
  { re: /^плотнику$/iu, label: 'Плотник' },
  { re: /^грузчику$/iu, label: 'Грузчик' },
  { re: /^инженеру$/iu, label: 'Инженер' },
  { re: /^технологу$/iu, label: 'Технолог' },
  { re: /^бухгалтеру$/iu, label: 'Бухгалтер' },
  { re: /^директору$/iu, label: 'Директор' },
  { re: /^рабочему$/iu, label: 'Рабочий' },
  { re: /^работнику$/iu, label: 'Работник' },
  { re: /^сотруднику$/iu, label: 'Сотрудник' },
];

function normalizeRussianItemPhraseToNominative(rawPhrase: string): string {
  const cleaned = rawPhrase
    .replace(/^[«"'„“]|[»"'”]$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';

  const words = cleaned.split(' ').map((word, idx) => {
    const lower = word.toLowerCase();
    const exactAccMap: Record<string, string> = {
      спецодежду: 'спецодежда',
      спецоснастку: 'спецоснастка',
      спецобувь: 'спецобувь',
      каску: 'каска',
      форму: 'форма',
      куртку: 'куртка',
      жилетку: 'жилетка',
      арматуру: 'арматура',
      краску: 'краска',
      грунтовку: 'грунтовка',
      штукатурку: 'штукатурка',
      шпаклевку: 'шпаклевка',
      шпатлевку: 'шпатлевка',
      плитку: 'плитка',
      доску: 'доска',
      фанеру: 'фанера',
      трубу: 'труба',
      проволоку: 'проволока',
      сетку: 'сетка',
      пленку: 'пленка',
      плёнку: 'плёнка',
      бумагу: 'бумага',
      смазку: 'смазка',
      бетономешалку: 'бетономешалка',
      продукцию: 'продукция',
      упаковку: 'упаковка',
      рабочую: 'рабочая',
      защитную: 'защитная',
      строительную: 'строительная',
      готовую: 'готовая',
    };
    if (exactAccMap[lower]) {
      const mapped = exactAccMap[lower];
      return idx === 0 ? mapped.charAt(0).toUpperCase() + mapped.slice(1) : mapped;
    }
    return idx === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word;
  });

  return words.join(' ').trim();
}

function normalizeInflectedPersonPhrase(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';

  // Handle "супруге Валеева" / "супруги Валеева" -> "Супруга Валеева"
  const spouseMatch = cleaned.match(/^супруг[еиуой]\s+([А-ЯЁ][а-яё]+(?:\s+[А-ЯЁ]\.?\s*[А-ЯЁ]\.?)?)$/iu);
  if (spouseMatch) {
    return `Супруга ${spouseMatch[1].trim()}`;
  }

  // Handle masculine genitive/dative surname + initials (with optional trailing dot: "Валеева В.В" or "Валеева В.В.")
  const mascInit = cleaned.match(
    /^([А-ЯЁ][а-яё]+(?:ова|ева|ёва|ина|ына|ову|еву|ёву|ину|ыну))\s+([А-ЯЁ])\.\s*([А-ЯЁ])\.?$/u
  );
  if (mascInit) {
    const surNom = mascInit[1].slice(0, -1);
    return `${surNom} ${mascInit[2]}.${mascInit[3]}.`;
  }

  // Handle feminine genitive/dative surname + optional initials ("Валеевой" -> "Валеева", "Валеевой А.С." -> "Валеева А.С.")
  const femMatch = cleaned.match(
    /^([А-ЯЁ][а-яё]+(?:овой|евой|ёвой|иной|ыной|ской|цкой))(?:\s+([А-ЯЁ])\.\s*([А-ЯЁ])\.?)?$/u
  );
  if (femMatch) {
    const surNom = /(?:ской|цкой)$/iu.test(femMatch[1])
      ? femMatch[1].replace(/ой$/iu, 'ая')
      : femMatch[1].replace(/ой$/iu, 'а');
    if (femMatch[2] && femMatch[3]) {
      return `${surNom} ${femMatch[2]}.${femMatch[3]}.`;
    }
    return surNom;
  }

  return normalizeDativeEmployeeHint(cleaned);
}

function extractMultiSumAndFinancialNotes(text: string): {
  multiSumTotal?: number;
  multiSumNote?: string;
  financialNotesSummaryHint?: string;
} {
  const isMultiValueContext =
    /вексел|облигац|ценн\p{L}*\s+бумаг|(?:два|две|три|четыре|несколько)\s+\p{L}+.*(?:один|одн[ао]|перв\p{L}*).*(?:второ\p{L}*|друг\p{L}*)|(?:один|перв\p{L}*)\s+(?:на|за|по|номиналом|-|—)\s*\d[\d\s\u00A0]*.*(?:второ\p{L}*)\s*(?:на|за|по|номиналом|-|—)?\s*\d/iu.test(
      text
    );
  if (!isMultiValueContext) return {};

  // 1. If structured securities / promissory notes with (principal, % rate) pairs exist, sum ONLY those note principals!
  const structuredNotes = extractFinancialNotesFromText1C(text);
  if (structuredNotes.length >= 2) {
    const notesSum =
      Math.round((structuredNotes.reduce((s, n) => s + n.principal, 0) + Number.EPSILON) * 100) /
      100;
    const summaryHint = structuredNotes
      .map(
        (n) =>
          `${n.label || `Вексель №${n.index}`}: ${n.principal.toLocaleString('ru-RU')} ₽ (под ${n.ratePercent}%)`
      )
      .join(', ');
    const partsStr = structuredNotes.map((n) => `${n.principal.toLocaleString('ru-RU')} ₽`).join(' + ');
    return {
      multiSumTotal: notesSum,
      multiSumNote: `Суммированы номиналы ценных бумаг из условия: ${partsStr} = ${notesSum.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽`,
      financialNotesSummaryHint: summaryHint,
    };
  }

  // 2. Scrub dates, requisite codes, doc numbers, percentages, and physical quantities/months
  const scrubbed = scrubNonMonetaryNumbersForInlineSum(text);

  const rawMatches = Array.from(
    scrubbed.matchAll(/(\d{1,3}(?:[\s\u00A0]\d{3})+(?:[.,]\d{1,2})?|\b\d{4,8}(?:[.,]\d{1,2})?\b)/g)
  );
  let amounts = rawMatches
    .map((m) => parseRussianNumber(m[1]))
    .filter((n) => Number.isFinite(n) && n >= 100);

  if (amounts.length < 2) return {};

  // Guard against "на сумму 820 000 руб.: 280 000 руб. и 540 000 руб." or "280 000 и 540 000, всего 820 000"
  if (amounts.length >= 3) {
    const restAfterFirst =
      Math.round((amounts.slice(1).reduce((a, b) => a + b, 0) + Number.EPSILON) * 100) / 100;
    const initBeforeLast =
      Math.round((amounts.slice(0, -1).reduce((a, b) => a + b, 0) + Number.EPSILON) * 100) / 100;
    if (Math.abs(amounts[0] - restAfterFirst) < 0.05) {
      amounts = amounts.slice(1);
    } else if (Math.abs(amounts[amounts.length - 1] - initBeforeLast) < 0.05) {
      amounts = amounts.slice(0, -1);
    }
  }

  const sum = Math.round((amounts.reduce((a, b) => a + b, 0) + Number.EPSILON) * 100) / 100;
  const pctMatches = Array.from(text.matchAll(/(\d+(?:[.,]\d+)?)\s*%/g)).map((m) => m[1]);

  let financialNotesSummaryHint: string | undefined;
  if (/вексел|облигац|ценн\p{L}*\s+бумаг/iu.test(text)) {
    const labelBase = /облигац/iu.test(text) ? 'Облигация' : 'Вексель';
    financialNotesSummaryHint = amounts
      .map((amt, idx) => {
        const pct = pctMatches[idx] ? ` (под ${pctMatches[idx]}%)` : '';
        return `${labelBase} №${idx + 1}: ${amt.toLocaleString('ru-RU')} ₽${pct}`;
      })
      .join(', ');
  }

  const partsText = amounts.map((a) => `${a.toLocaleString('ru-RU')} ₽`).join(' + ');
  return {
    multiSumTotal: sum,
    multiSumNote: `Суммированы номиналы / части из условия: ${partsText} = ${sum.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽`,
    financialNotesSummaryHint,
  };
}

function normalizeDativeEmployeeHint(rawEmp: string): string {
  const trimmed = rawEmp.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  const tokens = trimmed.split(' ');
  const first = tokens[0];
  const roleEntry = DATIVE_ROLE_TO_NOMINATIVE.find((r) => r.re.test(first));
  if (roleEntry) {
    if (tokens.length === 1) return roleEntry.label;
    const restNorm = normalizeDativeEmployeeHint(tokens.slice(1).join(' '));
    return `${roleEntry.label} ${restNorm}`.trim();
  }
  // Masculine dative surname + initials: e.g. "Федорову Ф.Ф.", "Кузнецову А.И.", "Бельскому С.В."
  if (
    /^(?:[А-ЯЁ][а-яё]+(?:ову|еву|ёву|ину|ыну|скому|цкому))(?:\s+[А-ЯЁ]\.\s*[А-ЯЁ]\.?|\s+[А-ЯЁ]\.)?$/u.test(
      trimmed
    )
  ) {
    const surNom = /(?:скому|цкому)$/iu.test(tokens[0])
      ? tokens[0].replace(/(?:скому|цкому)$/iu, (m) => `${m.slice(0, -3)}ий`)
      : tokens[0].replace(/у$/iu, '');
    return [surNom, ...tokens.slice(1)].join(' ');
  }
  // Feminine dative surname + initials: e.g. "Федоровой А.В.", "Бельской Е.С."
  if (
    /^(?:[А-ЯЁ][а-яё]+(?:овой|евой|ёвой|иной|ыной|ской|цкой))(?:\s+[А-ЯЁ]\.\s*[А-ЯЁ]\.?|\s+[А-ЯЁ]\.)$/u.test(
      trimmed
    )
  ) {
    const surNom = /(?:ской|цкой)$/iu.test(tokens[0])
      ? tokens[0].replace(/ой$/iu, 'ая')
      : tokens[0].replace(/ой$/iu, 'а');
    return [surNom, ...tokens.slice(1)].join(' ');
  }
  // Full 3-part dative FIO: e.g. "Федорову Федору Федоровичу" / "Петровой Анне Сергеевне"
  if (tokens.length === 3) {
    const [sur, given, patr] = tokens;
    if (/(?:овичу|евичу|ичу)$/iu.test(patr) && /[уе]$/iu.test(given)) {
      const surNom = /(?:ову|еву|ёву|ину|ыну)$/iu.test(sur)
        ? sur.slice(0, -1)
        : /(?:скому|цкому)$/iu.test(sur)
          ? `${sur.slice(0, -3)}ий`
          : /у$/iu.test(sur)
            ? sur.slice(0, -1)
            : sur;
      const givenNom = /ю$/iu.test(given) ? `${given.slice(0, -1)}й` : given.replace(/[уе]$/iu, '');
      const patrNom = patr.slice(0, -1);
      return `${surNom} ${givenNom} ${patrNom}`;
    }
    if (/(?:овне|евне|ичне)$/iu.test(patr) && /е$/iu.test(given)) {
      const surNom = /(?:овой|евой|ёвой|иной|ыной)$/iu.test(sur)
        ? `${sur.slice(0, -2)}а`
        : sur;
      const givenNom = `${given.slice(0, -1)}а`;
      const patrNom = `${patr.slice(0, -1)}а`;
      return `${surNom} ${givenNom} ${patrNom}`;
    }
  }
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function inferVatFromTextAndCell(
  description: string,
  vatRateCell = ''
): {
  vatRate?: number;
  vatRule?: 'included' | 'on_top' | 'none';
} {
  const combined = `${vatRateCell} ${description}`.trim();
  if (/ндс\s+не\s+облаг|не\s+облаг\p{L}*\s+ндс|без\s+налога\s*\(?\s*ндс/iu.test(combined)) {
    return { vatRule: 'none', vatRate: 0 };
  }
  if (
    /(?:по\s+)?цен\p{L}*\s+без\s*(?:уч[её]та\s*)?ндс|стоимост\p{L}*\s+без\s*(?:уч[её]та\s*)?ндс|кроме\s+того\s+ндс|плюс\s*ндс|сверху\s*ндс|\+\s*ндс|ндс\s+сверху|начисл\p{L}*\s+ндс\s+сверху/iu.test(
      combined
    )
  ) {
    const m = combined.match(/(\d{1,2})\s*%/);
    return {
      vatRule: 'on_top',
      vatRate: m ? Number(m[1]) : 20,
    };
  }
  if (/без\s*ндс/iu.test(combined)) {
    return { vatRule: 'none', vatRate: 0 };
  }
  if (vatRateCell) {
    const m = vatRateCell.match(/(\d{1,2})/);
    if (m) {
      const r = Number(m[1]);
      return { vatRate: r, vatRule: r === 0 ? 'none' : 'included' };
    }
  }
  const descRate = description.match(/ндс\s*\(?(\d{1,2})\s*%\)?/iu);
  if (descRate) {
    const r = Number(descRate[1]);
    return { vatRate: r, vatRule: r === 0 ? 'none' : 'included' };
  }
  return {};
}

export function extractRequisitesFromFreeText(
  text: string,
  reportingYear?: number,
  explicitColumnAmount?: number
): ExtractedFreeTextRequisites {
  const slashInnKpp = text.match(/(?:^|[^\d])(\d{10}|\d{12})\s*\/\s*(\d{9})(?=$|[^\d])/);
  const innMatch =
    text.match(/ИНН[\s.:№-]*(\d{10}|\d{12})\b/i) ||
    (slashInnKpp ? [slashInnKpp[0], slashInnKpp[1]] : null) ||
    text.match(/\((\d{10}|\d{12})\)/);
  const kppMatch =
    text.match(/КПП[\s.:№-]*(\d{9})\b/i) ||
    (slashInnKpp ? [slashInnKpp[0], slashInnKpp[2]] : null);
  const rsMatch = text.match(
    /(?:р\/сч?|расч[её]тн\p{L}*\s+сч[её]т|казначейск\p{L}*\s+сч[её]т)[\s.:№-]*(\d{20})\b/iu
  );
  const ksMatch = text.match(
    /(?:к\/сч?|корр?(?:еспондентск\p{L}*)?\s+сч[её]т|екс)[\s.:№-]*(\d{20})\b/iu
  );
  const bikMatch = text.match(/БИК[\s.:№-]*(\d{9})\b/i);

  const charterInfo = extractCharterCapitalInfo1C(text, explicitColumnAmount);
  const isCharterFormationWithOwnOrg = Boolean(charterInfo.ownOrganization);

  let counterparty = isCharterFormationWithOwnOrg ? '' : extractCounterpartyFromText1C(text);
  // 1. Quoted legal entity with Russian or straight/curly quotes (fallback if not extracted)
  if (!counterparty && !isCharterFormationWithOwnOrg) {
    const legalQuoted = text.match(
      /(?:^|[^\p{L}\p{N}])(ООО|АО|ПАО|ЗАО|НАО|ГУП|МУП|ФГУП|АНО|НКО)\s*[«"'„“]([^»"'”]{2,80})[»"'”]/iu
    );
    if (legalQuoted) {
      counterparty = `${legalQuoted[1].toUpperCase()} «${legalQuoted[2].trim()}»`;
    }
  }

  // 2. Tax / Treasury / Social Fund agency (e.g. "МИ ФНС №10 по СПб", "ИФНС № 15", "УФК по г. Санкт-Петербургу")
  if (!counterparty && !isCharterFormationWithOwnOrg) {
    const govMatch = text.match(
      /(?:^|[^\p{L}\p{N}])((?:МИ\s*ФНС|Межрайонн\p{L}+\s+ИФНС|ИФНС|УФНС|УФК|ОСФР|СФР|ФНС)(?:\s+России)?(?:\s*№\s*\d+)?(?:\s+по\s+(?:г\.\s*)?[А-Яа-яЁё.-]+(?:\s+[А-Яа-яЁё.-]+)?)?)(?=\s*[,(;]|$|\s+ИНН|\s+КПП|\s+р\/с)/iu
    );
    if (govMatch) {
      counterparty = govMatch[1].replace(/\s+/g, ' ').trim();
    }
  }

  // 3. Individual entrepreneur (ИП Фамилия И.О. / ИП Фамилия Имя Отчество)
  if (!counterparty && !isCharterFormationWithOwnOrg) {
    const ipMatch = text.match(
      /(?:^|[^\p{L}\p{N}])(ИП\s+[А-ЯЁ][а-яё]+(?:\s+(?:[А-ЯЁ]\.\s*[А-ЯЁ]\.?|[А-ЯЁ][а-яё.]+)){1,2})/u
    );
    if (ipMatch) {
      counterparty = ipMatch[1].replace(/\s+/g, ' ').trim();
    }
  }

  // 4. Unquoted legal entity (e.g. "ПАО МегаФон", "ПАО Сбербанк", "АО Ростелеком", "ООО Комус")
  if (!counterparty && !isCharterFormationWithOwnOrg) {
    const legalUnquoted = text.match(
      /(?:^|[^\p{L}\p{N}])(ООО|АО|ПАО|ЗАО|ГУП|МУП)\s+([А-ЯЁA-Z][А-Яа-яЁёA-Za-z0-9-]{2,40}(?:\s+[А-ЯЁA-Z][А-Яа-яЁёA-Za-z0-9-]{2,30})?)/u
    );
    if (legalUnquoted) {
      counterparty = `${legalUnquoted[1].toUpperCase()} «${legalUnquoted[2].trim()}»`;
    }
  }

  let contractNumber = '';
  let contractDate = '';
  const ctrMatch =
    text.match(
      /(?:договор[ауом]?|дог\.)\s*(?:поставки|подряда|аренды|оказания\s+услуг|купли-продажи)?\s*№\s*([А-Яа-яA-Za-z0-9/_-]+)(?:\s*от\s*(\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?|\d{4}-\d{2}-\d{2}))?/iu
    ) ||
    text.match(
      /(?:договор[ауом]?|дог\.)\s*([0-9][А-Яа-яA-Za-z0-9/_-]*)(?:\s*от\s*(\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?|\d{4}-\d{2}-\d{2}))?/iu
    );
  if (ctrMatch) {
    contractNumber = ctrMatch[1].trim();
    if (ctrMatch[2]) {
      contractDate = reportingYear
        ? normalizeOperationDateToReportingYear(ctrMatch[2], reportingYear)
        : normalizeDateISO(ctrMatch[2]);
    }
  }

  let docNumber = '';
  const docMatch = text.match(
    /(?:счет-фактур\w*|счёт-фактур\w*|с\/ф|упд|накладн\w*|торг-12|акт\w*|п\/п|платежн\w+\s+поручен\w*)\s*№\s*([А-Яа-яA-Za-z0-9/_-]+)/i
  );
  if (docMatch) {
    docNumber = docMatch[1].trim();
  }

  // Extract quantity, nomenclature & unitPrice from text (including multi-item qty*price lists!)
  let quantity: number | undefined;
  let unitPrice: number | undefined;
  let nomenclatureHint: string | undefined;
  let employeeHint: string | undefined;
  let productionObjectHint: string | undefined;
  let multiItemListTotal: number | undefined;
  let multiItemListNote: string | undefined;

  const multiQtyPriceRegex =
    /(\d+(?:[.,]\d+)?)\s*(тыс\.?\s*шт\.?|шт\.?|ед\.?|компл\.?|уп(?:ак)?\.?|рул\.?|пач\p{L}*\.?|меш\p{L}*\.?|бан\p{L}*\.?|кор\p{L}*\.?|лист\p{L}*\.?|п\.?\s*м\.?|пог\.?\s*м\.?|кв\.?\s*м\.?|куб\.?\s*м\.?|м2|м3|м(?=$|[\s.,;/)])|кг|т(?=$|[\s.,;)])|тонн\p{L}*|л(?=$|[\s.,;/)]))(?:\s+[А-Яа-яЁёA-Za-z0-9«»"'-]+(?:\s+[А-Яа-яЁёA-Za-z0-9«»"'-]+){0,5}?)?\s+(?:по\s+цене|по\s+стоимости|по|[*×xх])(?:\s+(?:без\s*(?:уч[её]та\s*)?ндс(?:\s*\d+\s*%)?|с\s*(?:уч[её]том\s*)?ндс(?:\s*\d+\s*%)?|в\s*т\.?\s*ч\.?\s*ндс(?:\s*\d+\s*%)?|вкл\.?\s*ндс|за\s+[а-яё.]+))*\s*(\d{1,3}(?:[\s\u00A0]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?|р\.?)(?:\/[а-яё.]+)?/giu;
  const allQtyPricePairs = Array.from(text.matchAll(multiQtyPriceRegex))
    .map((m) => {
      const rawQ = parseRussianNumber(m[1]);
      const unitStr = (m[2] || '').toLowerCase();
      const q = /^тыс/.test(unitStr) ? rawQ * 1000 : rawQ;
      const p = parseRussianNumber(m[3]);
      return { q, p, prod: Math.round((q * p + Number.EPSILON) * 100) / 100 };
    })
    .filter((x) => x.q > 0 && x.p > 0);

  if (allQtyPricePairs.length >= 2) {
    multiItemListTotal =
      Math.round((allQtyPricePairs.reduce((s, x) => s + x.prod, 0) + Number.EPSILON) * 100) / 100;
    multiItemListNote = `Суммированы позиции ТМЦ из условия: ${allQtyPricePairs
      .map((x) => `${x.q} × ${x.p.toLocaleString('ru-RU')} ₽`)
      .join(' + ')} = ${multiItemListTotal.toLocaleString('ru-RU', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} ₽`;
  }

  const qtyPriceAdjacentMatch = text.match(
    /(\d+(?:[.,]\d+)?)\s*(тыс\.?\s*шт\.?|шт\.?|ед\.?|компл\.?|уп(?:ак)?\.?|рул\.?|пач\p{L}*\.?|меш\p{L}*\.?|бан\p{L}*\.?|п\.?\s*м\.?|кв\.?\s*м\.?|м2|м3|м(?=$|[\s.,;/)])|кг|т(?=$|[\s.,;)])|тонн\p{L}*|л(?=$|[\s.,;/)]))\s*(?:по\s*(?:цене\s*)?(?:(?:без\s*(?:уч[её]та\s*)?ндс(?:\s*\d+\s*%)?|с\s*(?:уч[её]том\s*)?ндс(?:\s*\d+\s*%)?|в\s*т\.?\s*ч\.?\s*ндс(?:\s*\d+\s*%)?|вкл\.?\s*ндс)\s*)?|[*×xх]\s*)(\d{1,3}(?:[\s\u00A0]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?|р\.?)(?:\s*(?:\/|за\s+)(?:шт|ед|м2|м3|кг|т)\.?)?/iu
  );
  const qtyItemPriceMatch = !qtyPriceAdjacentMatch
    ? text.match(
        /(\d+(?:[.,]\d+)?)\s*(тыс\.?\s*шт\.?|шт\.?|ед\.?|компл\.?|уп(?:ак)?\.?|рул\.?|пач\p{L}*\.?|меш\p{L}*\.?|бан\p{L}*\.?|вед\p{L}*\.?|п\.?\s*м\.?|кв\.?\s*м\.?|м2|м3|м(?=$|[\s.,;/)])|кг|т(?=$|[\s.,;)])|тонн\p{L}*|л(?=$|[\s.,;/)]))\s+([А-Яа-яЁёA-Za-z«»"'-][А-Яа-яЁёA-Za-z0-9\s«»"'-]{1,70}?)\s+(?:по\s+цене|по\s+стоимости|по)(?:\s+(?:без\s*(?:уч[её]та\s*)?ндс(?:\s*\d+\s*%)?|с\s*(?:уч[её]том\s*)?ндс(?:\s*\d+\s*%)?|в\s*т\.?\s*ч\.?\s*ндс(?:\s*\d+\s*%)?|вкл\.?\s*ндс|за\s+(?:шт|ед)\.?))*\s*(\d{1,3}(?:[\s\u00A0]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?|р\.?)/iu
      )
    : null;

  if (allQtyPricePairs.length >= 2) {
    // Keep quantity/unitPrice undefined so single-item qty*price doesn't overwrite multiSumTotal!
  } else if (qtyPriceAdjacentMatch) {
    const rawQ = parseRussianNumber(qtyPriceAdjacentMatch[1]);
    const q = /^тыс/i.test(qtyPriceAdjacentMatch[2]) ? rawQ * 1000 : rawQ;
    const p = parseRussianNumber(qtyPriceAdjacentMatch[3]);
    if (q > 0) quantity = q;
    if (p > 0) unitPrice = p;
  } else if (qtyItemPriceMatch) {
    const rawQ = parseRussianNumber(qtyItemPriceMatch[1]);
    const q = /^тыс/i.test(qtyItemPriceMatch[2]) ? rawQ * 1000 : rawQ;
    const rawBetweenItem = qtyItemPriceMatch[3]
      .replace(/^(?:продукци[яию]|товар[аыов]*|материал[аыов]*|издели[яй])\s+/iu, '')
      .trim();
    const p = parseRussianNumber(qtyItemPriceMatch[4]);
    if (q > 0) quantity = q;
    if (p > 0) unitPrice = p;
    if (rawBetweenItem.length >= 2) {
      nomenclatureHint = normalizeRussianItemPhraseToNominative(rawBetweenItem);
    }
  } else {
    const qtyOnlyMatch = text.match(
      /(?:в\s+кол(?:-ве|ичестве)\s*)?((?:\d{1,3}(?:[\s\u00A0]\d{3})+|\d+)(?:[.,]\d+)?)\s*(тыс\.?\s*шт\.?|шт\.?|штук|ед\.?|компл\.?|уп(?:ак)?\.?|рул\.?|пач\p{L}*\.?|меш\p{L}*\.?|бан\p{L}*\.?|вед\p{L}*\.?|кв\.?\s*м\.?|куб\.?\s*м\.?|пог\.?\s*м\.?|п\.?\s*м\.?|м2|м3|кг|тонн\p{L}*)(?=$|[^\p{L}])/iu
    );
    if (qtyOnlyMatch) {
      const rawQ = parseRussianNumber(qtyOnlyMatch[1]);
      const q = /^тыс/i.test(qtyOnlyMatch[2]) ? rawQ * 1000 : rawQ;
      if (q > 0) quantity = q;
    }
  }

  // A. Internal write-off to object / production: e.g. "Передан кирпич на объект для производства трубы"
  const internalWriteoffMatch = text.match(
    /(?:передан\p{L}*|списан\p{L}*|отпущен\p{L}*|израсходован\p{L}*|направлен\p{L}*)\s+(?:со\s+склада\s+)?([А-Яа-яЁё][А-Яа-яЁё0-9\s«»"'-]{1,45}?)(?:\s+\d+(?:[.,]\d+)?\s*(?:шт|ед|компл|упак|рул|пач\p{L}*|меш\p{L}*|бан\p{L}*|вед\p{L}*|м2|м3|кг|т|л)\.?)?\s+(?:на\s+объект|в\s+производств\p{L}*|на\s+строительств\p{L}*|для\s+производств\p{L}*|для\s+строительств\p{L}*|для\s+изготовлен\p{L}*|в\s+цех|на\s+участок|на\s+нужды|на\s+ремонт)(?:\s+(?:для\s+)?(производств\p{L}*\s+[А-Яа-яЁё0-9\s«»"'-]{2,40}|строительств\p{L}*\s+[А-Яа-яЁё0-9\s«»"'-]{2,40}|изготовлен\p{L}*\s+[А-Яа-яЁё0-9\s«»"'-]{2,40}|[А-Яа-яЁё0-9«»"'-]{2,35}))?/iu
  );
  if (internalWriteoffMatch && !/(?:^|\s)от\s+(?:ООО|АО|ПАО|ЗАО|ОАО|ИП)(?=$|[^\p{L}])/iu.test(text)) {
    const rawItem = internalWriteoffMatch[1]
      .replace(/^(?:материалы?|сырь[её]|строительн\p{L}+\s+материалы?)\s+/iu, '')
      .trim();
    const normItem = normalizeRussianItemPhraseToNominative(rawItem);
    if (normItem.length >= 2) {
      nomenclatureHint = normItem;
    }

    const tailPurposeMatch = text.match(
      /(?:для\s+|на\s+)(производств[аоуе]\s+[А-Яа-яЁё0-9\s«»"'-]{2,40}|строительств[аоуе]\s+[А-Яа-яЁё0-9\s«»"'-]{2,40}|изготовлени[яею]\s+[А-Яа-яЁё0-9\s«»"'-]{2,40})/iu
    );
    if (tailPurposeMatch && tailPurposeMatch[1]) {
      const phrase = tailPurposeMatch[1]
        .replace(/\s+(?:по\s+требован|со\s+склад|в\s+кол|сумма|без\s+ндс).*$/iu, '')
        .trim();
      const normalizedPurpose = phrase
        .replace(/^производства(?=\s|$)/iu, 'Производство')
        .replace(/^производство(?=\s|$)/iu, 'Производство')
        .replace(/^строительства(?=\s|$)/iu, 'Строительство')
        .replace(/^строительство(?=\s|$)/iu, 'Строительство')
        .replace(/^изготовления(?=\s|$)/iu, 'Изготовление');
      productionObjectHint =
        normalizedPurpose.charAt(0).toUpperCase() + normalizedPurpose.slice(1);
    } else if (/на\s+объект(?=$|[^\p{L}])/iu.test(text)) {
      productionObjectHint = 'Основной объект строительства (производства)';
    }
  }

  // B. Workwear / special tooling / inventory issued to employee: e.g. "Выдали спецодежду каменщику Фадееву Ф.Ф." / "Выдана каска мастеру Петрову И.И."
  const workwearMatch = text.match(
    /(?:выда(?:ли|н[аоы]?)|передан[аоы]?)\s+(?:со\s+склада\s+)?((?:рабоч\p{L}*\s+|защитн\p{L}*\s+)?(?:спецодежд\p{L}*|спецоснастк\p{L}*|спецобув\p{L}*|сиз|инвентар\p{L}*|хозпринадлежност\p{L}*|инструмент\p{L}*|каск\p{L}*|форм\p{L}*|халат\p{L}*|комбинезон\p{L}*|перчатк\p{L}*|костюм\p{L}*|жилет\p{L}*))(?:\s+\d+(?:[.,]\d+)?\s*(?:шт|компл|ед|пар)\.?)?(?:\s+(?:в\s+эксплуатацию\s+)?([А-Яа-яЁё-]+(?:\s+[А-ЯЁ][а-яё-]+)?(?:\s+[А-ЯЁ]\.\s*[А-ЯЁ]\.?)?))?/iu
  );
  if (workwearMatch) {
    const normWw = normalizeRussianItemPhraseToNominative(workwearMatch[1]);
    if (normWw.length >= 2) {
      nomenclatureHint = normWw;
    }
    if (workwearMatch[2]) {
      const rawEmp = workwearMatch[2]
        .replace(/^(?:в|на|со|по|для)(?=$|[^\p{L}]).*$/iu, '')
        .trim();
      if (rawEmp.length >= 3) {
        const extractedFullFio = extractPersonFioFromText1C(text);
        employeeHint = extractedFullFio
          ? normalizeEmployeeOrFounderName1C(extractedFullFio, { obliqueContext: true })
          : normalizeDativeEmployeeHint(rawEmp);
      }
    }
  }

  // C. Fixed asset commissioning / Production output (supports both "Введен в эксплуатацию X" and "Введен бетоносмеситель в эксплуатацию (СПИ 28 мес)")
  if (!nomenclatureHint) {
    const osCommBetweenMatch = text.match(
      /(?:введ[её]н[аоы]?|передан[аоы]?)\s+(?:объект\s+ос\s+|основн\p{L}*\s+средств\p{L}*\s+)?([А-Яа-яЁё][А-Яа-яЁё0-9\s«»"'-]{2,45}?)\s+в\s+эксплуатац/iu
    );
    const osCommAfterMatch = !osCommBetweenMatch
      ? text.match(
          /(?:введ[её]н\p{L}*\s+в\s+эксплуатац\p{L}*|ввод\s+в\s+эксплуатац\p{L}*|принят\p{L}*\s+к\s+уч[её]ту(?:\s+объект\s+ОС)?)\s+([А-Яа-яЁё][А-Яа-яЁё0-9\s«»"'-]{2,45}?)(?=\s*(?:[,.;()]|$|\s+и\s+принят|\s+принят\p{L}*\s+к\s+уч|\s+в\s+состав|\s+на\s+сч[её]т|\s+по\s+акту|\s+по\s+первоначальн|\s+стоимост|\s+на\s+сумму|\s+инв))/iu
        )
      : null;
    const rawOsItem = (osCommBetweenMatch?.[1] || osCommAfterMatch?.[1] || '').trim();
    if (
      rawOsItem &&
      !/^(?:спецодежд|спецоснастк|спецобув|инвентар|хозпринадлежност)/iu.test(rawOsItem)
    ) {
      nomenclatureHint = normalizeRussianItemPhraseToNominative(rawOsItem);
    }
  }

  if (!nomenclatureHint) {
    const prodOutMatch = text.match(
      /(?:выпущен\p{L}*|оприходован\p{L}*\s+из\s+производств\p{L}*|сдан\p{L}*\s+на\s+склад)\s+(?:готов\p{L}*\s+продукци\p{L}*\s*)?([А-Яа-яЁё][А-Яа-яЁё0-9\s«»"'-]{2,45}?)(?=\s*(?:\d+\s*(?:шт|ед|т|м)|[,.;()]|$|\s+по\s+планов|\s+на\s+сумму))/iu
    );
    if (prodOutMatch && prodOutMatch[1]) {
      const rawProd = prodOutMatch[1].replace(/^готовая\s+продукция\s*/iu, '').trim();
      nomenclatureHint = normalizeRussianItemPhraseToNominative(rawProd || 'Готовая продукция');
    }
  }

  // C2. Parenthesized nomenclature with quantity: "(Плита ПВХ в количестве 284 шт)" or in-kind charter capital "в виде 2 вагон-бытовок"
  if (!nomenclatureHint) {
    const parenItemMatch = text.match(
      /\(\s*([А-ЯЁ][А-Яа-яЁёA-Za-z0-9\s«»"'-]{2,45}?)\s+в\s+(?:количеств[еа]|кол-ве)\s+\d+/u
    );
    if (parenItemMatch && parenItemMatch[1]) {
      nomenclatureHint = cleanNomenclatureName1C(parenItemMatch[1]);
    }
  }
  if (!nomenclatureHint) {
    const inKindMatch = text.match(
      /в\s+виде\s+(?:\d+\s+)?([А-Яа-яЁёA-Za-z0-9\s-]{3,40}?)(?=\s*[(.,;]|$)/iu
    );
    if (inKindMatch && inKindMatch[1]) {
      nomenclatureHint = cleanNomenclatureName1C(inKindMatch[1]);
    }
  }

  // D. Extract nomenclature hint before quantity (purchases & sales: "за оконные блоки 133 шт", "за заготовку МДФ в кол-ве 284 шт", "Поступила от ООО Конкурент заготовка МДФ (284 шт)")
  if (!nomenclatureHint) {
    const nomBeforeQty = text.match(
      /(?:за\s+|поставлен[аыо]?(?:\s+(?:готов\p{L}*\s+)?продукци[яию]|\s+товар\p{L}*)?\s+|отгружен[аыо]?(?:\s+(?:готов\p{L}*\s+)?продукци[яию]|\s+товар\p{L}*)?\s+|реализован[аыо]?(?:\s+(?:готов\p{L}*\s+)?продукци[яию]|\s+товар\p{L}*)?\s+|продан[аыо]?(?:\s+товар\p{L}*|\s+продукци[яию])?\s+|поступил[аио]?(?:\s+от\s+(?:ООО|АО|ПАО|ЗАО|ИП)\s*(?:[«"'„“][^»"'”]+[»"'”]|\S+))?\s+|приобретен[аыо]?(?:\s+за\s+наличн\p{L}*\s+расч[её]т)?(?:\s+материал\p{L}*|\s+товар\p{L}*|\s+оборудован\p{L}*)?(?:\s+у\s+(?:ООО|АО|ПАО|ЗАО|ИП)\s*(?:[«"'„“][^»"'”]+[»"'”]|\S+))?\s+|оприходован[аыо]?\s+)([А-Яа-яЁёA-Za-z«»"'-][А-Яа-яЁёA-Za-z0-9\s«»"'-]{2,55}?)\s*(?:\(\s*|\s+в\s+кол(?:-ве|ичестве)\s+|\s+)\d+(?:[.,]\d+)?\s*(?:шт|ед|компл|упак|рул|пач\p{L}*|меш\p{L}*|бан\p{L}*|вед\p{L}*|м2|м3|кг|т|л)/iu
    );
    if (nomBeforeQty && nomBeforeQty[1]) {
      const cleanedNom = nomBeforeQty[1]
        .replace(/^(?:товары|материалы|сырье|оборудование|готовая\s+продукция|продукция)\s+/iu, '')
        .trim();
      if (cleanedNom.length >= 2) {
        nomenclatureHint = cleanNomenclatureName1C(
          normalizeRussianItemPhraseToNominative(cleanedNom)
        );
      }
    }
  }

  // E. Purchase or sale of named item without explicit quantity right after item (including "Поступила смазка для автомобилей", "Приобретен кирпич (материал)")
  if (!nomenclatureHint) {
    const nomPurchaseSimple = text.match(
      /(?:поступил[аио]?(?:\s+от\s+(?:ООО|АО|ПАО|ЗАО|ИП)\s*(?:[«"'„“][^»"'”]+[»"'”]|\S+))?|приобретен[аыо]?|купил[аи]?|закуплен[аыо]?|поставлен[аыо]?|отгружен[аыо]?|реализован[аыо]?|получен[аыо]?)\s+(?:продукци[яию]\s+|товар[ыа]?\s+|материал[ыа]?\s+)?([А-Яа-яЁёA-Za-z«»"'-][А-Яа-яЁёA-Za-z0-9\s«»"'-]{2,50}?)(?=\s*(?:[,.;()]|$|\s+(?:от|у|покупател\p{L}*|заказчик\p{L}*|поставщик\p{L}*|на\s+склад|по\s+накладн|по\s+счет|по\s+упд|по\s+цене|на\s+сумму|в\s+сумме|за\s+\d|стоимост|в\s+кол)))/iu
    );
    if (
      nomPurchaseSimple &&
      nomPurchaseSimple[1] &&
      !/^(?:на\s+р\/с|на\s+расч|за\s+наличн|оплата|доплата|платеж|аванс|выручка|денежные|доля|вклад|счет|исполнительн\p{L}*\s+лист|(?:два|три|четыре|несколько)?\s*вексел|облигац)/iu.test(
        nomPurchaseSimple[1].trim()
      )
    ) {
      nomenclatureHint = cleanNomenclatureName1C(
        normalizeRussianItemPhraseToNominative(nomPurchaseSimple[1])
      );
    }
  }

  if (nomenclatureHint) {
    nomenclatureHint = cleanNomenclatureName1C(nomenclatureHint, text) || undefined;
  }

  // E2. Accountable person / employee FIO (счёт 71.01, "через Федорова Ф.Ф.", "Главному бухгалтеру", etc.)
  const throughPersonMatch = text.match(
    /(?:^|[^\p{L}])через\s+(?:подотч[её]тн\p{L}*\s+лиц\p{L}*\s+|сотрудник\p{L}*\s+)?([А-ЯЁ][а-яё-]{2,30}\s+[А-ЯЁ]\.\s*[А-ЯЁ]\.?)/iu
  );
  if (throughPersonMatch && throughPersonMatch[1]) {
    employeeHint = normalizeEmployeeOrFounderName1C(throughPersonMatch[1], {
      obliqueContext: true,
    });
  }
  if (!employeeHint) {
    const accBeforeMatch = text.match(
      /(?:[Вв]ыда(?:но|н[аы]?|ли)|[Пп]еречислен[аоы]?|[Вв]ыплачен[аоы]?)\s+(?:из\s+кассы\s+|с\s+р\/с(?:ч)?\s+|с\s+расч[её]тн\p{L}*\s+сч[её]та\s+|на\s+карту\s+)?(?:сотруднику\s+|работнику\s+|подотч[её]тному\s+лицу\s+)?([А-ЯЁ][а-яё]+(?:\s+(?:[А-ЯЁ]\.\s*[А-ЯЁ]\.?|[А-ЯЁ][а-яё.]+)){0,2})\s+(?:[Пп]од\s*отч[её]т|[Пп]одотч[её]т|на\s+хоз(?:яйственн\p{L}*)?\s*нужд|на\s+командиров)/u
    );
    const accAfterMatch = !accBeforeMatch
      ? text.match(
          /(?:[Пп]од\s*отч[её]т|[Пп]одотч[её]т|[Аа]вансов\p{L}*\s+отч[её]т(?:\s*№\s*\S+)?|[Оо]статок\s+подотч[её]тн\p{L}*\s+сумм|[Оо]т\s+подотч[её]тн\p{L}*\s+лица|[Оо]тчитал(?:ся|ась))\s+(?:сотрудник[ауом]?\s+|работник[ауом]?\s+|подотч[её]тн\p{L}*\s+лиц[ауом]?\s+)?((?:[Гг]лавн\p{L}*|[Гг]лан\p{L}*)\s+бухгалтер\p{L}*|[А-ЯЁ][а-яё]+(?:\s+(?:[А-ЯЁ]\.\s*[А-ЯЁ]\.?|[А-ЯЁ][а-яё.]+)){0,2})/u
        )
      : null;
    const rawAccFio = (accBeforeMatch?.[1] || accAfterMatch?.[1] || '')
      .replace(/\s+(?:на\s+сумму|в\s+сумме|на\s+хоз|на\s+командиров|за\s+приобретен|по\s+рко|по\s+пко).*$/iu, '')
      .trim();
    if (rawAccFio.length >= 2) {
      employeeHint = normalizeEmployeeOrFounderName1C(rawAccFio, { obliqueContext: true });
    }
  }
  if (!employeeHint && !counterparty) {
    const fallbackPerson = extractPersonFioFromText1C(text);
    if (fallbackPerson) {
      employeeHint = normalizeEmployeeOrFounderName1C(fallbackPerson);
    }
  }

  // F. HR hiring / transfer / employment order / employee tax deduction notice
  let employeePositionHint: string | undefined;
  let monthlySalaryHint: number | undefined;
  let hireStartDateHint: string | undefined;

  const hireMatch = text.match(
    /(?:[Пп]ринят[аы]?\s+на\s+работу|[Пп]ри[её]м\s+на\s+работу|[Оо]формлен[аы]?\s+в\s+штат|[Зз]аключ[её]н\s+трудовой\s+договор\s+с)(?:\s+с\s+\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?)?\s+(?:(?:сотрудник[аом]?|работник[аом]?)\s+)?(?:([А-Яа-яЁё.-]{2,25}(?:\s+[А-Яа-яЁё.-]{2,25})?)\s+)?([А-ЯЁ][а-яё-]+(?:\s+(?:[А-ЯЁ]\.\s*[А-ЯЁ]\.?|[А-ЯЁ][а-яё.]+)){1,2})/u
  );
  if (hireMatch && hireMatch[2]) {
    const preRole = (hireMatch[1] ?? '').trim();
    if (
      preRole &&
      !/^(?:на\s+должность|в\s+должности|в\s+штат|по\s+совместительству)$/iu.test(preRole)
    ) {
      employeePositionHint = /^ген\.?\s*директор$/iu.test(preRole)
        ? 'Генеральный директор'
        : preRole;
    }
    const candEmp = hireMatch[2]
      .replace(/\s+(?:на\s+должност|в\s+должност|с\s+оклад|по\s+оклад|в\s+основн|в\s+отдел).*$/iu, '')
      .trim();
    if (candEmp.length >= 2) {
      employeeHint = normalizeEmployeeOrFounderName1C(candEmp, { obliqueContext: false });
    }
  }
  if (
    !employeeHint &&
    /(?:[Пп]ринят[аы]?\s+на\s+работу|[Пп]ри[её]м\s+на\s+работу|[Оо]формлен[аы]?\s+в\s+штат)/u.test(text)
  ) {
    const roleOnlyMatch = text.match(
      /(?:[Пп]ринят[аы]?\s+на\s+работу|[Пп]ри[её]м\s+на\s+работу|[Оо]формлен[аы]?\s+в\s+штат)\s+(?:на\s+должность\s+)?((?:главн\p{L}*|глан\p{L}*)\s+бухгалтер|ген(?:еральн\p{L}*)?\.?\s*директор|[а-яё-]{4,25}(?:\s+[а-яё-]{4,25})?)(?=\s*(?:\(|с\s+оклад|по\s+оклад|[,.;]|$))/iu
    );
    if (roleOnlyMatch && roleOnlyMatch[1]) {
      const cleanRole = roleOnlyMatch[1].replace(/\s+/g, ' ').trim();
      const capRole = /^(?:главн|глан)\p{L}*\s+бухгалтер$/iu.test(cleanRole)
        ? 'Главный бухгалтер'
        : cleanRole.charAt(0).toUpperCase() + cleanRole.slice(1);
      if (!employeePositionHint) employeePositionHint = capRole;
      employeeHint = capRole;
    }
  }
  const transferMatch = !hireMatch
    ? text.match(
        /(?:сотрудник|работник)?\s*([А-ЯЁ][а-яё-]+(?:\s+[А-ЯЁ]\.\s*[А-ЯЁ]\.?)?)\s+переведен\p{L}*\s+на\s+должност/iu
      )
    : null;
  if (transferMatch && transferMatch[1]) {
    employeeHint = normalizeEmployeeOrFounderName1C(transferMatch[1].trim(), {
      obliqueContext: false,
    });
  }

  if (/принят\p{L}*\s+на\s+работу|при[её]м\s+на\s+работу|принять\s+на\s+работу/iu.test(text)) {
    const hireDateFromText = text.match(
      /(?:принят\p{L}*\s+на\s+работу|при[её]м\s+на\s+работу|принять\s+на\s+работу)[^.;]{0,40}?(?:^|[^\p{L}])с\s*(\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?)/iu
    );
    if (hireDateFromText && hireDateFromText[1]) {
      hireStartDateHint = normalizeOperationDateToReportingYear(
        hireDateFromText[1],
        reportingYear ?? DEFAULT_REPORTING_YEAR
      );
    }
  }

  const posMatch = text.match(
    /(?:на\s+должность|в\s+должности|должность)[\s:«"']*([А-Яа-яЁё0-9\s-]{3,40}?)(?=\s*(?:[,.;()«»"']|$|\s+с\s+окладом|\s+оклад|\s+по\s+трудов|\s+в\s+подразделен|\s+в\s+цех|\s+в\s+отдел))/iu
  );
  if (posMatch && posMatch[1]) {
    const rawPos = posMatch[1].trim();
    const nomPos = DATIVE_ROLE_TO_NOMINATIVE.find((r) => r.re.test(rawPos))?.label || rawPos;
    employeePositionHint =
      /^каменщика$/iu.test(nomPos)
        ? 'Каменщик'
        : /^менеджера$/iu.test(nomPos)
          ? 'Менеджер'
          : /^инженера$/iu.test(nomPos)
            ? 'Инженер'
            : nomPos.charAt(0).toUpperCase() + nomPos.slice(1);
  }

  const taxDeductionInfo = extractEmployeeTaxDeductions1C(text);
  const isTaxDeductionNotice = /уведомлени\p{L}*.*(?:имущественн\p{L}*|налогов\p{L}*)\s+вычет/iu.test(
    text
  );
  if (isTaxDeductionNotice && !employeeHint) {
    employeeHint = extractPersonFioFromText1C(text) || undefined;
  }

  const salaryMatch =
    !isTaxDeductionNotice && !/оклад\s+не\s+изменил/iu.test(text)
      ? scrubNonMonetaryNumbersForInlineSum(text).match(
          /(?:с\s+окладом|должностн\p{L}*\s+оклад\p{L}*|оклад(?:\s+составляет)?|тарифн\p{L}*\s+ставк\p{L}*|фот(?:\s+за\s+месяц|\s+составляет)?)[\s:=—-]*(\d{1,3}(?:[\s\u00A0]\d{3})+(?:[.,]\d{1,2})?|\b\d{4,8}(?:[.,]\d{1,2})?\b)/iu
        )
      : null;
  if (salaryMatch && salaryMatch[1]) {
    const sal = parseRussianNumber(salaryMatch[1]);
    if (sal > 0) {
      monthlySalaryHint = sal;
    }
  } else if (
    !isTaxDeductionNotice &&
    explicitColumnAmount &&
    explicitColumnAmount > 0 &&
    explicitColumnAmount < 50_000_000 &&
    /(?:принят\p{L}*\s+на\s+работу|при[её]м\s+на\s+работу|оформлен\p{L}*\s+в\s+штат|\bс\s+окладом\b)/iu.test(
      text
    ) &&
    !/оклад\s+не\s+изменил/iu.test(text)
  ) {
    monthlySalaryHint = explicitColumnAmount;
  }

  // G. Useful life (СПИ) for Fixed Assets commissioning / depreciation: supports "72 мес = 6 лет", "6 лет 11 мес.", "6 лет"
  const usefulLifeMonthsHint = extractUsefulLifeMonths1C(text);

  // H. Writ of Execution (Исполнительный лист) & Alimony Remittance (76.41)
  let alimonyRecipientHint: string | undefined;
  let alimonyRatePercentHint: number | undefined;
  let alimonyShareLabelHint: string | undefined;
  let alimonyFixedAmountHint: number | undefined;
  let writStartDateHint: string | undefined;

  const isCommercialCourtWrit =
    /неуй?стойк|штраф|пен[ия]|по\s+дог|в\s+адрес\s+(?:ооо|ао|пао|зао|ип)|по\s+иску\s+(?:ооо|ао|пао|зао|ип)/iu.test(
      text
    );
  const isWritText =
    /исполнительн\p{L}*\s+лист/iu.test(text) &&
    !isCommercialCourtWrit &&
    !/перечислен|выплачен|уплачен|списан|погашен/iu.test(text);
  const isAlimonyPayoutText =
    !isCommercialCourtWrit &&
    /(?:перечислен|выплачен|уплачен|списан|погашен)\p{L}*.*(?:алимент|по\s+исполнительн\p{L}*\s+лист\p{L}*\s+(?:алимент|супруг|в\s+пользу))/iu.test(
      text
    );

  if (isWritText) {
    const debtorMatch =
      text.match(
        /(?:взыскан\p{L}*|удержан\p{L}*)\s+(?:алимент\p{L}*\s+)?с\s+(?:сотрудника\s+|работника\s+)?([А-ЯЁ][а-яё-]{2,}(?:\s+[А-ЯЁ]\.?\s*[А-ЯЁ]\.?)?)/u
      ) ||
      text.match(
        /исполнительн\p{L}*\s+лист\s+(?:№\s*\S+\s+)?(?:от\s+\S+\s+)?на\s+(?:сотрудника\s+|работника\s+)?([А-ЯЁ][а-яё-]{2,}\s+[А-ЯЁ]\.?\s*[А-ЯЁ]\.?)/iu
      );
    if (debtorMatch && debtorMatch[1]) {
      employeeHint = normalizeEmployeeOrFounderName1C(debtorMatch[1], { obliqueContext: true });
    }
    const benefitMatch = text.match(
      /в\s+пользу\s+([А-Яа-яЁё][А-Яа-яЁё.\s-]{2,45}?)(?=\s*(?:[,;()]|\.{2,}|$|\s+в\s+период|\s+с\s+\d|\s+в\s+размер|\s+в\s+тверд|\s+ежемесячн|\s+на\s+содержан|\s+по\s+|\s+от\s+|\s+инн|\s+\d))/iu
    );
    if (benefitMatch && benefitMatch[1]) {
      const cleanedRec = benefitMatch[1].replace(/\.+$/, '').trim();
      alimonyRecipientHint = normalizeInflectedPersonPhrase(cleanedRec);
    } else if (employeeHint) {
      alimonyRecipientHint = `Получатель алиментов (${employeeHint})`;
    }

    const writStartM = text.match(
      /(?:в\s+период\s+с|начиная\s+с|удерживать\s+с|\bс)\s*(\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?)/iu
    );
    if (writStartM && writStartM[1]) {
      writStartDateHint = normalizeOperationDateToReportingYear(
        writStartM[1],
        reportingYear ?? DEFAULT_REPORTING_YEAR
      );
    }

    const fixedAlimonyM = text.match(
      /(?:в\s+размере|в\s+тверд\p{L}*\s+(?:денежн\p{L}*\s+)?сумм\p{L}*|ежемесячн\p{L}*)[^0-9%]{0,25}?(\d{1,3}(?:[\s\u00A0]\d{3})+|\d{4,})\s*(?:₽|руб\.?|р\.?)/iu
    );
    const pctExplicit = text.match(/(\d{1,2}(?:[.,]\d{1,2})?)\s*%/);
    if (
      (fixedAlimonyM ||
        (explicitColumnAmount && explicitColumnAmount > 0 && explicitColumnAmount < 50_000_000)) &&
      !pctExplicit
    ) {
      const fixedVal = fixedAlimonyM
        ? parseRussianNumber(fixedAlimonyM[1])
        : (explicitColumnAmount ?? 0);
      if (fixedVal > 0) {
        alimonyFixedAmountHint = fixedVal;
        alimonyRatePercentHint = 0;
        const [intPart, decPart] = Math.abs(Math.round((fixedVal + Number.EPSILON) * 100) / 100)
          .toFixed(2)
          .split('.');
        alimonyShareLabelHint = `фикс. ${intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${decPart} ₽`;
      }
    } else if (pctExplicit) {
      alimonyRatePercentHint = Number(pctExplicit[1].replace(',', '.'));
      alimonyShareLabelHint = `${pctExplicit[1]}%`;
    } else if (/\b1\s*\/\s*4\b|четверт|одного\s+реб[её]нк/iu.test(text)) {
      alimonyRatePercentHint = 25;
      alimonyShareLabelHint = '1/4 (25%)';
    } else if (/\b1\s*\/\s*3\b|трет\p{L}*|двух\s+дет/iu.test(text)) {
      alimonyRatePercentHint = 33.33;
      alimonyShareLabelHint = '1/3 (33,33%)';
    } else if (/\b1\s*\/\s*2\b|половин|тр[её]х\s+дет/iu.test(text)) {
      alimonyRatePercentHint = 50;
      alimonyShareLabelHint = '1/2 (50%)';
    } else if (/алимент/iu.test(text)) {
      alimonyRatePercentHint = 25;
      alimonyShareLabelHint = '1/4 (25%)';
    }
  } else if (isAlimonyPayoutText) {
    const recPayoutMatch = text.match(
      /алимент\p{L}*\s+([А-Яа-яЁё][А-Яа-яЁё.\s-]{2,45}?)(?=\s*(?:[,;()]|$|\s+инн|\s+р\/с|\s+бик|\s+на\s+сумму|\s+в\s+сумме|\s+и\s+супруг))/iu
    );
    if (recPayoutMatch && recPayoutMatch[1]) {
      alimonyRecipientHint = normalizeInflectedPersonPhrase(recPayoutMatch[1].trim());
    }
  }

  // I. Multi-sum promissory notes / securities ("Приобретено два векселя (один на 280 000 под 13% , второй - 540 000 под 11%)")
  const multiSum = extractMultiSumAndFinancialNotes(text);
  const parsedNotesList = extractFinancialNotesFromText1C(text, explicitColumnAmount);
  if (!nomenclatureHint && (multiSum.financialNotesSummaryHint || parsedNotesList.length > 0)) {
    nomenclatureHint = /облигац/iu.test(text)
      ? 'Долговые ценные бумаги (облигации)'
      : 'Векселя третьих лиц';
  }

  // J. Recurring contract fee & loan/security interest rate & order total from qty * unitPrice
  const isContractSignOrInvoice = isNonPostingManagementOrPolicyText(text);
  const recurringTerms = isContractSignOrInvoice
    ? extractRecurringContractTerms1C(text, explicitColumnAmount)
    : null;
  const ratePctMatch = text.match(
    /(?:под|по\s+ставк\p{L}*|ставк\p{L}*)\s*(\d{1,2}(?:[.,]\d{1,2})?)\s*%/iu
  );
  const interestRatePercentHint = ratePctMatch
    ? Number(ratePctMatch[1].replace(',', '.'))
    : undefined;

  const orderTotalAmountHint =
    quantity && quantity > 0 && unitPrice && unitPrice > 0
      ? Math.round((quantity * unitPrice + Number.EPSILON) * 100) / 100
      : undefined;

  const founderSharesHint =
    charterInfo.founders.length > 0
      ? charterInfo.founders
          .filter((f) => f.founderName && (f.amount ?? 0) > 0)
          .map((f) => ({
            founderName: f.founderName,
            sharePercent: f.sharePercent,
            amount: f.amount ?? 0,
          }))
      : undefined;

  const cleanBik = bikMatch ? bikMatch[1] : '';
  const bankInfo = cleanBik ? resolveBankInfoByBik(cleanBik) : undefined;

  return {
    inn: isCharterFormationWithOwnOrg ? '' : innMatch ? innMatch[1] : '',
    kpp: isCharterFormationWithOwnOrg ? '' : kppMatch ? kppMatch[1] : '',
    bankAccount: rsMatch ? rsMatch[1] : '',
    corrAccount: ksMatch ? ksMatch[1] : bankInfo?.corrAccount || '',
    bik: cleanBik,
    bankName: bankInfo?.bankName || '',
    counterparty,
    contractNumber,
    contractDate,
    docNumber,
    quantity,
    unitPrice,
    nomenclatureHint,
    employeeHint,
    employeePositionHint,
    monthlySalaryHint,
    employeeChildCountHint: taxDeductionInfo.childCount,
    employeeIsSingleParentHint: taxDeductionInfo.isSingleParent,
    employeePropertyDeductionHint:
      taxDeductionInfo.propertyTaxDeduction ||
      (isTaxDeductionNotice && explicitColumnAmount && explicitColumnAmount >= 10_000
        ? explicitColumnAmount
        : undefined),
    founderSharesHint,
    orderTotalAmountHint,
    usefulLifeMonthsHint,
    productionObjectHint,
    alimonyRecipientHint,
    alimonyRatePercentHint,
    alimonyShareLabelHint,
    alimonyFixedAmountHint,
    writStartDateHint,
    hireStartDateHint,
    financialNotesSummaryHint: multiSum.financialNotesSummaryHint,
    financialNotesListHint: parsedNotesList.length > 0 ? parsedNotesList : undefined,
    periodicPaymentAmountHint: recurringTerms?.periodicAmount,
    interestRatePercentHint,
    multiSumTotal: multiItemListTotal ?? multiSum.multiSumTotal,
    multiSumNote: multiItemListNote ?? multiSum.multiSumNote,
    explicitCorrespondences: extractExplicitCorrespondencesFromText1C(text),
  };
}

export interface SheetGlobalDefaults {
  defaultBik: string;
  defaultBankName: string;
  defaultCorrAccount: string;
  orgBankAccount: string;
  rawHeaderNotes: string[];
}

export function extractSheetHeaderDefaults(
  matrix: unknown[][],
  headerRowIdx: number
): SheetGlobalDefaults {
  let foundBik = '';
  let foundOrgAccount = '';
  const rawHeaderNotes: string[] = [];

  const scanLimit = headerRowIdx > 0 ? headerRowIdx : Math.min(matrix.length, 8);
  const rowsToInspect: unknown[][] = [];
  for (let i = 0; i < scanLimit; i++) {
    if (Array.isArray(matrix[i])) rowsToInspect.push(matrix[i]);
  }
  // Also inspect top 5 rows across all columns (in case bank BIK is in a right-side note cell on the header row!)
  for (let i = scanLimit; i < Math.min(matrix.length, scanLimit + 4); i++) {
    if (Array.isArray(matrix[i])) {
      const joined = matrix[i].map((c) => String(c ?? '')).join(' ');
      if (/бик\s+сбербанк|банк\s+по\s+умолчан|044030653/i.test(joined)) {
        rowsToInspect.push(matrix[i]);
      }
    }
  }

  for (const row of rowsToInspect) {
    const lineText = row
      .map((c) => (c instanceof Date ? '' : String(c ?? '').trim()))
      .filter(Boolean)
      .join(' ')
      .trim();
    if (!lineText) continue;

    // Skip pure column header lines
    if (/^№\s+дата\s+содержан/i.test(lineText)) continue;

    if (lineText.length >= 4 && rawHeaderNotes.length < 6) {
      rawHeaderNotes.push(lineText);
    }

    const bikExplicit =
      lineText.match(/БИК(?:\s+[А-Яа-яЁёA-Za-z«»"'-]+){0,3}[\s.:№=-]*(\d{9})\b/iu) ||
      lineText.match(/\b(04\d{7})\b/);
    if (bikExplicit && !foundBik) {
      foundBik = bikExplicit[1];
    }

    const accExplicit = lineText.match(
      /(?:р\/сч?|расч[её]тн\p{L}*\s+сч[её]т)[\s.:№=-]*(\d{20})\b/iu
    );
    if (accExplicit && !foundOrgAccount) {
      foundOrgAccount = accExplicit[1];
    }
  }

  const effectiveBik = foundBik || DEFAULT_SBERBANK_BIK;
  const bankInfo = resolveBankInfoByBik(
    effectiveBik,
    effectiveBik === DEFAULT_SBERBANK_BIK ? DEFAULT_SBERBANK_NAME : ''
  );

  return {
    defaultBik: bankInfo.bik,
    defaultBankName: bankInfo.bankName,
    defaultCorrAccount: bankInfo.corrAccount || DEFAULT_SBERBANK_CORR,
    orgBankAccount: foundOrgAccount,
    rawHeaderNotes,
  };
}

export function parse1CClientBankExchange(
  text: string,
  fileName: string,
  db1C: Database1CSnapshot | null,
  options?: { reportingYear?: number }
): RawDraftOperationInput[] {
  const lines = text.split(/\r?\n/);
  const headerAccounts = new Set<string>();
  if (db1C?.organization.bankAccount) {
    headerAccounts.add(db1C.organization.bankAccount.replace(/\D/g, ''));
  }
  for (const b of db1C?.bankAccounts ?? []) {
    if (b.accountNumber) headerAccounts.add(b.accountNumber.replace(/\D/g, ''));
  }

  const orgInn = (db1C?.organization.inn ?? '').replace(/\D/g, '');

  const drafts: RawDraftOperationInput[] = [];
  let inDoc = false;
  let currentDoc: Record<string, string> = {};
  let docIdx = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!inDoc && /^РасчСчет\s*=/i.test(line)) {
      const acc = line.split('=').slice(1).join('=').trim().replace(/\D/g, '');
      if (acc) headerAccounts.add(acc);
      continue;
    }

    if (/^СекцияДокумент/i.test(line)) {
      inDoc = true;
      currentDoc = {};
      const kind = line.split('=').slice(1).join('=').trim();
      if (kind) currentDoc['ВидДокумента'] = kind;
      continue;
    }

    if (/^КонецДокумента/i.test(line)) {
      if (inDoc) {
        docIdx++;
        const amount = parseRussianNumber(currentDoc['Сумма']);
        if (amount > 0) {
          const payerAcc = (currentDoc['ПлательщикСчет'] || currentDoc['ПлательщикРасчСчет'] || '').replace(/\D/g, '');
          const receiverAcc = (currentDoc['ПолучательСчет'] || currentDoc['ПолучательРасчСчет'] || '').replace(/\D/g, '');
          const payerInn = (currentDoc['ПлательщикИНН'] || '').replace(/\D/g, '');
          const receiverInn = (currentDoc['ПолучательИНН'] || '').replace(/\D/g, '');
          const payerBik = (currentDoc['ПлательщикБИК'] || '').replace(/\D/g, '');
          const receiverBik = (currentDoc['ПолучательБИК'] || '').replace(/\D/g, '');

          let direction: 'in' | 'out' = 'out';
          if (
            currentDoc['ДатаПоступило'] ||
            (orgInn && receiverInn === orgInn && payerInn !== orgInn) ||
            (receiverAcc && headerAccounts.has(receiverAcc) && !headerAccounts.has(payerAcc))
          ) {
            direction = 'in';
          } else if (
            currentDoc['ДатаСписано'] ||
            (orgInn && payerInn === orgInn) ||
            (payerAcc && headerAccounts.has(payerAcc))
          ) {
            direction = 'out';
          }

          const cpName =
            direction === 'out'
              ? currentDoc['Получатель1'] || currentDoc['Получатель'] || ''
              : currentDoc['Плательщик1'] || currentDoc['Плательщик'] || '';
          const cpInn = direction === 'out' ? receiverInn : payerInn;
          const cpKpp =
            direction === 'out'
              ? (currentDoc['ПолучательКПП'] || '').replace(/\D/g, '')
              : (currentDoc['ПлательщикКПП'] || '').replace(/\D/g, '');
          const cpBankAcc = direction === 'out' ? receiverAcc : payerAcc;
          const cpBik = direction === 'out' ? receiverBik : payerBik;

          const rawDateStr =
            (direction === 'out'
              ? currentDoc['ДатаСписано'] || currentDoc['Дата']
              : currentDoc['ДатаПоступило'] || currentDoc['Дата']) || currentDoc['Дата'];

          const date = options?.reportingYear
            ? normalizeOperationDateToReportingYear(rawDateStr, options.reportingYear)
            : normalizeDateISO(rawDateStr);

          const purpose = currentDoc['НазначениеПлатежа'] || '';
          const reqFromPurpose = extractRequisitesFromFreeText(purpose, options?.reportingYear);

          let vatRate: number | undefined;
          let vatRule: 'included' | 'on_top' | 'none' | undefined;
          let vatAmount: number | undefined;

          if (/без налога|без ндс|ндс не облагается/i.test(purpose)) {
            vatRule = 'none';
            vatRate = 0;
            vatAmount = 0;
          } else {
            const vatRateMatch = purpose.match(/ндс\s*\(?(\d{1,2})\s*%\)?/i);
            if (vatRateMatch) {
              vatRate = Number(vatRateMatch[1]);
              vatRule = 'included';
            }
            const vatSumMatch = purpose.match(
              /ндс(?:\s*\(?\d{1,2}\s*%\)?)?[\s—:-]*(\d[\d\s]*[.,-]\d{2})/i
            );
            if (vatSumMatch) {
              const rawVatStr = vatSumMatch[1].replace(/-(\d{2})$/, '.$1');
              const parsedVat = parseRussianNumber(rawVatStr);
              if (parsedVat > 0 && parsedVat < amount) {
                vatAmount = parsedVat;
              }
            }
          }

          drafts.push({
            rowKey: `bank_${fileName}_${docIdx}`,
            sourceFileName: fileName,
            date,
            docNumber: currentDoc['Номер'] || '',
            description:
              purpose ||
              `${currentDoc['ВидДокумента'] || 'Платёжное поручение'} № ${currentDoc['Номер'] || ''}`,
            amount,
            vatRate,
            vatRule,
            vatAmount,
            counterpartyName: cpName.trim(),
            counterpartyInn: cpInn,
            counterpartyKpp: cpKpp,
            counterpartyBankAccount: cpBankAcc || reqFromPurpose.bankAccount || undefined,
            counterpartyBik: cpBik || reqFromPurpose.bik || undefined,
            counterpartySource: cpInn.length === 10 || cpInn.length === 12 ? 'excel_explicit' : undefined,
            contractNumber: reqFromPurpose.contractNumber || undefined,
            contractDate: reqFromPurpose.contractDate || undefined,
            directionHint: direction,
          });
        }
      }
      inDoc = false;
      currentDoc = {};
      continue;
    }

    if (inDoc && line.includes('=')) {
      const eqIdx = line.indexOf('=');
      const k = line.slice(0, eqIdx).trim();
      const v = line.slice(eqIdx + 1).trim();
      if (k) currentDoc[k] = v;
    }
  }

  return drafts;
}

interface RowMapOutcome {
  draft: RawDraftOperationInput | null;
  skipReason?: string;
  isSilentStructuralRow?: boolean;
}

function mapTabularRowToDraft(params: {
  headers: string[];
  rawCells: unknown[];
  formattedCells: string[];
  fileName: string;
  rowKey: string;
  reportingYear: number;
  inheritedDate: string;
  sheetDefaults: SheetGlobalDefaults;
}): RowMapOutcome {
  const {
    headers,
    rawCells,
    formattedCells,
    fileName,
    rowKey,
    reportingYear,
    inheritedDate,
    sheetDefaults,
  } = params;

  const findColIdx = (patterns: RegExp[]): number => {
    for (const pat of patterns) {
      const idx = headers.findIndex((h) => pat.test(h));
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const getFormattedCol = (patterns: RegExp[]): string => {
    for (const pat of patterns) {
      const idx = headers.findIndex((h) => pat.test(h));
      if (idx >= 0) {
        const fmt = (formattedCells[idx] ?? '').trim();
        if (fmt) return fmt;
        const raw = rawCells[idx];
        if (raw !== undefined && raw !== null) {
          if (raw instanceof Date) {
            return normalizeOperationDateToReportingYear(raw, reportingYear);
          }
          const s = String(raw).trim();
          if (s) return s;
        }
      }
    }
    return '';
  };

  const getRawCol = (patterns: RegExp[]): unknown => {
    const idx = findColIdx(patterns);
    return idx >= 0 ? rawCells[idx] : undefined;
  };

  // Detect repeated header row or column numbering row ("1 | 2 | 3 | 4")
  const nonEmptyStrings = formattedCells.map((c) => c.trim()).filter(Boolean);
  if (nonEmptyStrings.length === 0) {
    return { draft: null, isSilentStructuralRow: true };
  }
  if (
    nonEmptyStrings.length >= 2 &&
    nonEmptyStrings.every((s, idx) => s === String(idx + 1))
  ) {
    return { draft: null, isSilentStructuralRow: true };
  }
  if (
    nonEmptyStrings.some((s) => /^(дата|содержание\s*операции|хозяйственная\s*операция)$/i.test(s)) &&
    nonEmptyStrings.some((s) => /сумма|№/i.test(s))
  ) {
    return { draft: null, isSilentStructuralRow: true };
  }

  const amountPatterns = [
    /^сумма$/i,
    /сумма\s*(с\s*ндс|документа|операции|платежа|рубл|,?\s*руб)/i,
    /^сумма[,\s]/i,
    /^amount$/i,
    /^оборот$/i,
  ];
  const rawAmtCell = getRawCol(amountPatterns);
  const fmtAmtCell = getFormattedCol(amountPatterns);
  const trimmedAmtCell = String(fmtAmtCell ?? rawAmtCell ?? '').trim();
  const isUnspacedRequisiteCodeInAmtCell =
    /^\d{9,20}$/.test(trimmedAmtCell) && !/[\s\u00A0.,₽]|руб/iu.test(trimmedAmtCell);
  let amount = isUnspacedRequisiteCodeInAmtCell
    ? 0
    : typeof rawAmtCell === 'number'
      ? rawAmtCell
      : parseRussianNumber(fmtAmtCell || rawAmtCell);

  // Also support separate Приход / Расход columns in bank/cash Excel tables
  let directionHint: 'in' | 'out' | undefined;
  if (Math.abs(amount) < 0.01) {
    const income = parseRussianNumber(getFormattedCol([/^приход/i, /^поступлен/i, /^кредит\s*сумма/i]));
    const outcome = parseRussianNumber(getFormattedCol([/^расход/i, /^списан/i, /^дебет\s*сумма/i]));
    if (income > 0) {
      amount = income;
      directionHint = 'in';
    } else if (outcome > 0) {
      amount = outcome;
      directionHint = 'out';
    }
  }

  const datePatterns = [/^дата/i, /^период/i, /^число$/i, /^date$/i];
  const rawDateVal = getRawCol(datePatterns);
  const fmtDateVal = getFormattedCol(datePatterns);
  const parsedDate =
    normalizeOperationDateToReportingYear(rawDateVal, reportingYear) ||
    normalizeOperationDateToReportingYear(fmtDateVal, reportingYear);
  const date = parsedDate || inheritedDate;

  const docNumber = getFormattedCol([/^номер/i, /^№\s*(?:п\/п|док|операц)?$/i, /^№$/i, /док.*№/i, /^doc/i]);
  const description = getFormattedCol([
    /содержан/i,
    /хозяйственн.*операц/i,
    /наименован.*операц/i,
    /текст.*операц/i,
    /назначен/i,
    /описан/i,
    /операци/i,
    /комментар/i,
    /основан/i,
    /^description$/i,
  ]);
  const counterpartyCell = getFormattedCol([
    /^контрагент/i,
    /^поставщик/i,
    /^покупатель/i,
    /^плательщик/i,
    /^получатель/i,
    /^организаци/i,
    /^counterparty/i,
  ]);
  const innCell = getFormattedCol([/^инн/i, /инн\s*контрагент/i, /^inn$/i]);
  const kppCell = getFormattedCol([/^кпп/i, /кпп\s*контрагент/i, /^kpp$/i]);
  const contractCell = getFormattedCol([/^договор/i, /^contract/i]);
  const nomCell = getFormattedCol([/^номенклатур/i, /^товар/i, /^наименован.*(?:товар|тмц|материал|ос)/i, /^услуг/i, /^item/i]);
  const whCell = getFormattedCol([/^склад/i, /^warehouse/i]);
  const expCell = getFormattedCol([/стать[яи]\s*затрат/i, /^субконто/i]);
  const nomGroupCell = getFormattedCol([/номенклатурн.*групп/i, /^объект(?:\s*строительств|\s*производств|\s*затрат)?$/i]);
  const empCell = getFormattedCol([/^сотрудник/i, /^работник/i, /^физ.*лиц/i, /^мол$/i, /материально.*ответствен/i]);
  const ddsCell = getFormattedCol([/стать[яи]\s*ддс/i, /движен.*денежн/i]);
  const qtyCell = getFormattedCol([/^количеств/i, /^кол-во/i, /^qty/i]);
  const priceCell = getFormattedCol([/^цена/i, /^стоимость\s*ед/i, /^price/i]);
  const vatCell = getFormattedCol([/^сумма\s*ндс/i, /^ндс\s*сумма/i, /^ндс[,\s]*руб/i]);
  const vatRateCell = getFormattedCol([/^ставка\s*ндс/i, /^%\s*ндс/i, /^ндс$/i]);
  const debitCell = normalizeAccountCode1C(getFormattedCol([/^счет\s*дт/i, /^счет\s*затрат/i, /^дебет$/i, /^дт$/i]));
  const creditCell = normalizeAccountCode1C(getFormattedCol([/^счет\s*кт/i, /^кредит$/i, /^кт$/i]));
  const actionSeqCell = getFormattedCol([
    /последовательност.*действ/i,
    /порядок.*действ/i,
    /инструкц.*1с/i,
  ]);

  // Skip summary/total rows ("Итого", "Всего", "Сальдо")
  const joinedText = `${description} ${counterpartyCell} ${nomCell}`.trim();
  if (/^(итого|всего|обороты\s+за|сальдо)(?=$|[^\p{L}])/iu.test(joinedText)) {
    return { draft: null, isSilentStructuralRow: true };
  }

  // If row has NO meaningful text (neither description, counterparty, nomenclature, nor explicit accounts) and no amount -> skip with reason if non-empty
  if (!joinedText && !debitCell && !creditCell && Math.abs(amount) < 0.01) {
    // Check if it was just a global note like "БИК Сбербанка 044030653" placed below
    const rawLinePreview = nonEmptyStrings.join(' | ');
    if (/бик\s*сбербанк|044030653|примечан/i.test(rawLinePreview)) {
      return { draft: null, isSilentStructuralRow: true };
    }
    return {
      draft: null,
      skipReason: 'Строка не содержит описания хозяйственной операции, контрагента или проводки',
    };
  }

  const extracted = extractRequisitesFromFreeText(
    `${description} ${counterpartyCell} ${contractCell}`,
    reportingYear,
    Math.abs(amount)
  );

  const inferredVat = inferVatFromTextAndCell(description, vatRateCell);
  const vatRate = inferredVat.vatRate;
  const vatRule = inferredVat.vatRule;

  const vatAmountParsed = parseRussianNumber(vatCell);
  const qtyParsed = parseRussianNumber(qtyCell) || extracted.quantity || 0;
  let unitPriceParsed = parseRussianNumber(priceCell) || extracted.unitPrice || 0;

  const rawExcelAmount =
    Math.abs(amount) >= 0.01
      ? Math.round((Math.abs(amount) + Number.EPSILON) * 100) / 100
      : undefined;
  let effectiveAmount = Math.abs(amount);
  let amountCalculationNote: string | undefined;

  // Detect unit-price placed into Amount column when description contains "... <qty> шт/кв.м/куб.м ... по цене (вкл. НДС / без НДС)" without an inline price number
  if (
    effectiveAmount >= 0.01 &&
    qtyParsed > 1 &&
    unitPriceParsed === 0 &&
    /по\s+цене(?:\s*\(?(?:вкл\.?\s*ндс|с\s*(?:уч[её]том\s*)?ндс(?:\s*\d+\s*%)?|без\s*(?:уч[её]та\s*)?ндс(?:\s*\d+\s*%)?|за\s+[а-яё.]+)\)?)?(?!\s*[-=:—]?\s*\d)/iu.test(
      description.trim()
    )
  ) {
    unitPriceParsed = effectiveAmount;
    effectiveAmount = Math.round((qtyParsed * unitPriceParsed + Number.EPSILON) * 100) / 100;
    amountCalculationNote = `В колонке указана цена за единицу (${unitPriceParsed.toFixed(2)} ₽): ${qtyParsed} × ${unitPriceParsed.toFixed(2)} ₽ = ${effectiveAmount.toFixed(2)} ₽`;
  } else if (effectiveAmount < 0.01 && extracted.multiSumTotal && extracted.multiSumTotal > 0) {
    effectiveAmount = extracted.multiSumTotal;
    amountCalculationNote = extracted.multiSumNote;
  } else if (effectiveAmount < 0.01 && qtyParsed > 0 && unitPriceParsed > 0) {
    effectiveAmount = Math.round((qtyParsed * unitPriceParsed + Number.EPSILON) * 100) / 100;
    amountCalculationNote = `Рассчитано из текста операции: ${qtyParsed} × ${unitPriceParsed.toFixed(2)} ₽ = ${effectiveAmount.toFixed(2)} ₽`;
  } else if (
    effectiveAmount < 0.01 &&
    description &&
    !isPureHrOrPolicyOrWritNoAmountText(description)
  ) {
    const parsedInline = extractSafeInlineMonetaryAmount(description);
    if (parsedInline > 0) {
      effectiveAmount = parsedInline;
    }
  }

  // Zero out posting amount for pure HR/policy/writ rows while preserving rawExcelAmount & monthlySalary!
  if (description && isPureHrOrPolicyOrWritNoAmountText(description)) {
    effectiveAmount = 0;
  }

  const isNonPostingRow = Boolean(description && isNonPostingManagementOrPolicyText(description));
  const finalInn = innCell.replace(/\D/g, '') || extracted.inn;
  const finalKpp = kppCell.replace(/\D/g, '') || extracted.kpp;
  let actionSeqHireStartDate: string | undefined;
  if (actionSeqCell && /принят\p{L}*\s+на\s+работу|при[её]м\s+на\s+работу|принять\s+на\s+работу/iu.test(actionSeqCell)) {
    const mStart = actionSeqCell.match(
      /(?:принят\p{L}*\s+на\s+работу|при[её]м\s+на\s+работу|принять\s+на\s+работу)[^.;]{0,40}?(?:^|[^\p{L}])с\s*(\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?)/iu
    );
    if (mStart?.[1]) {
      actionSeqHireStartDate = normalizeOperationDateToReportingYear(mStart[1], reportingYear);
    }
  }
  const effectiveHireStartDate = extracted.hireStartDateHint || actionSeqHireStartDate;
  const cleanedNomFinal = cleanNomenclatureName1C(
    nomCell || extracted.nomenclatureHint || '',
    description
  );

  return {
    draft: {
      rowKey,
      sourceFileName: fileName,
      date,
      docNumber: docNumber || extracted.docNumber,
      description: description || nomCell || counterpartyCell || 'Хозяйственная операция',
      amount: effectiveAmount,
      rawExcelAmount,
      orderTotalAmount:
        extracted.orderTotalAmountHint ||
        (qtyParsed > 0 && unitPriceParsed > 0
          ? Math.round((qtyParsed * unitPriceParsed + Number.EPSILON) * 100) / 100
          : undefined),
      needsAmount: !isNonPostingRow && effectiveAmount < 0.01 ? true : undefined,
      amountCalculationNote,
      vatRate,
      vatRule,
      vatAmount: vatAmountParsed > 0 ? vatAmountParsed : undefined,
      quantity: qtyParsed > 0 ? qtyParsed : undefined,
      unitPrice: unitPriceParsed > 0 ? unitPriceParsed : undefined,
      counterpartyName: counterpartyCell || extracted.counterparty,
      counterpartyInn: finalInn,
      counterpartyKpp: finalKpp,
      counterpartyBankAccount: extracted.bankAccount || undefined,
      counterpartyBik: extracted.bik || undefined,
      counterpartyBankName: extracted.bankName || undefined,
      counterpartyCorrAccount: extracted.corrAccount || undefined,
      counterpartySource:
        finalInn.length === 10 || finalInn.length === 12 ? 'excel_explicit' : undefined,
      organizationBik: sheetDefaults.defaultBik,
      organizationBankName: sheetDefaults.defaultBankName,
      organizationBankAccount: sheetDefaults.orgBankAccount || undefined,
      contractName: contractCell,
      contractNumber: extracted.contractNumber || undefined,
      contractDate: extracted.contractDate || undefined,
      nomenclatureName: cleanedNomFinal,
      nomenclatureGroupHint: nomGroupCell || extracted.productionObjectHint || undefined,
      warehouseName: whCell,
      expenseItemName: expCell,
      cashFlowItemName: ddsCell,
      employeeName: empCell
        ? normalizeEmployeeOrFounderName1C(empCell)
        : extracted.employeeHint || undefined,
      employeePosition: extracted.employeePositionHint,
      employeeHireStartDate: effectiveHireStartDate,
      monthlySalary: extracted.monthlySalaryHint,
      employeeChildCount: extracted.employeeChildCountHint,
      employeeIsSingleParent: extracted.employeeIsSingleParentHint,
      employeePropertyDeduction: extracted.employeePropertyDeductionHint,
      founderShares: extracted.founderSharesHint,
      usefulLifeMonths: extracted.usefulLifeMonthsHint,
      alimonyRecipientName: extracted.alimonyRecipientHint,
      alimonyRecipientInn: extracted.alimonyRecipientHint ? finalInn || undefined : undefined,
      alimonyRatePercent: extracted.alimonyRatePercentHint,
      alimonyShareLabel: extracted.alimonyShareLabelHint,
      alimonyFixedAmount: extracted.alimonyFixedAmountHint,
      writStartDate: extracted.writStartDateHint,
      financialNotesSummary: extracted.financialNotesSummaryHint,
      financialNotesList: extracted.financialNotesListHint,
      periodicPaymentAmount: extracted.periodicPaymentAmountHint,
      interestRatePercent: extracted.interestRatePercentHint,
      directionHint,
      actionSequenceHint: actionSeqCell || undefined,
      explicitDebit: debitCell || undefined,
      explicitCredit: creditCell || undefined,
      explicitCorrespondences: extracted.explicitCorrespondences?.length
        ? extracted.explicitCorrespondences
        : undefined,
    },
  };
}

interface ParsedMatrixResult {
  drafts: RawDraftOperationInput[];
  skipped: SkippedExcelRowReason[];
  sheetDefaults: SheetGlobalDefaults;
}

function parseRowsMatrixDetailed(params: {
  rawMatrix: unknown[][];
  formattedMatrix?: string[][];
  fileName: string;
  fileIndex: number;
  sheetName: string;
  reportingYear: number;
}): ParsedMatrixResult {
  const {
    rawMatrix,
    formattedMatrix,
    fileName,
    fileIndex,
    sheetName,
    reportingYear,
  } = params;

  const emptyDefaults: SheetGlobalDefaults = {
    defaultBik: DEFAULT_SBERBANK_BIK,
    defaultBankName: DEFAULT_SBERBANK_NAME,
    defaultCorrAccount: DEFAULT_SBERBANK_CORR,
    orgBankAccount: '',
    rawHeaderNotes: [],
  };

  if (rawMatrix.length === 0) {
    return { drafts: [], skipped: [], sheetDefaults: emptyDefaults };
  }

  // Locate header row within first 25 rows
  let headerRowIdx = -1;
  let bestScore = 0;

  const headerPatterns = [
    /дата|период|число|date/i,
    /сумма|приход|расход|amount|оборот/i,
    /контрагент|поставщик|покупатель|плательщик|получатель/i,
    /содержан|хозяйственн|назначен|описан|операци|номенклатур/i,
    /номер|^№|дебет|кредит|инн/i,
  ];

  for (let i = 0; i < Math.min(rawMatrix.length, 25); i++) {
    const row = formattedMatrix?.[i] ?? rawMatrix[i];
    if (!Array.isArray(row)) continue;
    const cells = row.map((c) => String(c ?? '').trim());
    let score = 0;
    for (const pat of headerPatterns) {
      if (cells.some((c) => c.length > 0 && c.length <= 55 && pat.test(c))) score++;
    }
    if (score > bestScore && score >= 2) {
      bestScore = score;
      headerRowIdx = i;
    }
  }

  const sheetDefaults = extractSheetHeaderDefaults(rawMatrix, headerRowIdx);
  let lastValidDate =
    inferDefaultMonthStartFromContext(
      sheetName,
      fileName,
      sheetDefaults.rawHeaderNotes,
      reportingYear
    ) || buildSafeIsoDate(reportingYear, 1, 1);

  if (headerRowIdx >= 0) {
    const headerSource = formattedMatrix?.[headerRowIdx] ?? rawMatrix[headerRowIdx];
    const headers = headerSource.map((c) => String(c ?? '').trim());
    const drafts: RawDraftOperationInput[] = [];
    const skipped: SkippedExcelRowReason[] = [];

    for (let r = headerRowIdx + 1; r < rawMatrix.length; r++) {
      const rawRow = rawMatrix[r];
      const fmtRow =
        formattedMatrix?.[r] ??
        (Array.isArray(rawRow)
          ? rawRow.map((c) =>
              c instanceof Date
                ? normalizeOperationDateToReportingYear(c, reportingYear)
                : String(c ?? '').trim()
            )
          : []);

      if (
        !Array.isArray(rawRow) ||
        rawRow.every((c, idx) => {
          const f = (fmtRow[idx] ?? '').trim();
          return (c === null || c === undefined || String(c).trim() === '') && !f;
        })
      ) {
        continue;
      }

      const rowKey = `${fileIndex}_${sheetName}_${r + 1}`;
      const outcome = mapTabularRowToDraft({
        headers,
        rawCells: rawRow,
        formattedCells: fmtRow,
        fileName,
        rowKey,
        reportingYear,
        inheritedDate: lastValidDate,
        sheetDefaults,
      });

      if (outcome.draft) {
        if (outcome.draft.date) {
          lastValidDate = outcome.draft.date;
        } else {
          outcome.draft.date = lastValidDate;
        }
        drafts.push(outcome.draft);
      } else if (!outcome.isSilentStructuralRow && outcome.skipReason) {
        skipped.push({
          fileName,
          sheetName,
          rowNumber: r + 1,
          rawPreview: fmtRow.filter(Boolean).join(' | ').slice(0, 120),
          reason: outcome.skipReason,
        });
      }
    }

    return { drafts, skipped, sheetDefaults };
  }

  // Fallback: headerless rows [№?, date?, description, amount?] — NEVER drop rows with empty amount if description is meaningful!
  const drafts: RawDraftOperationInput[] = [];
  const skipped: SkippedExcelRowReason[] = [];

  for (let r = 0; r < rawMatrix.length; r++) {
    const row = rawMatrix[r];
    if (!Array.isArray(row) || row.length < 1) continue;
    const fmtRow =
      formattedMatrix?.[r] ??
      row.map((c) =>
        c instanceof Date
          ? normalizeOperationDateToReportingYear(c, reportingYear)
          : String(c ?? '').trim()
      );

    const nonEmpty = fmtRow.map((s) => s.trim()).filter(Boolean);
    if (nonEmpty.length === 0) continue;

    const joinedPreview = nonEmpty.join(' ');
    if (/бик\s*сбербанк|044030653|^(итого|всего|сальдо)\b/iu.test(joinedPreview)) {
      continue;
    }

    let rowDate = '';
    let dateColIndex = -1;
    for (let cIdx = 0; cIdx < row.length; cIdx++) {
      const cand =
        normalizeOperationDateToReportingYear(row[cIdx], reportingYear) ||
        normalizeOperationDateToReportingYear(fmtRow[cIdx], reportingYear);
      if (cand && String(fmtRow[cIdx] ?? row[cIdx]).trim().length <= 22) {
        rowDate = cand;
        dateColIndex = cIdx;
        break;
      }
    }

    if (rowDate) {
      lastValidDate = rowDate;
    }

    // Find rightmost numeric amount column (excluding short row index in col 0 and 10/12-digit INN)
    let amount = 0;
    let amountColIndex = -1;
    for (let cIdx = row.length - 1; cIdx >= 0; cIdx--) {
      if (cIdx === dateColIndex) continue;
      if (cIdx === 0 && /^\d{1,3}[.)]?$/.test((fmtRow[0] ?? '').trim())) continue;
      const cellStr = (fmtRow[cIdx] ?? String(row[cIdx] ?? '')).trim();
      if (!cellStr || /[А-Яа-яЁёA-Za-z]{4,}/.test(cellStr)) continue;
      if (/^\d{9,20}$/.test(cellStr.replace(/\s/g, ''))) continue;
      const num =
        typeof row[cIdx] === 'number'
          ? (row[cIdx] as number)
          : parseRussianNumber(cellStr);
      if (num > 0) {
        amount = num;
        amountColIndex = cIdx;
        break;
      }
    }

    const descParts = fmtRow.filter((cell, idx) => {
      const t = cell.trim();
      if (!t) return false;
      if (idx === dateColIndex || idx === amountColIndex) return false;
      if (idx === 0 && /^\d{1,3}[.)]?$/.test(t)) return false;
      return t.length >= 3;
    });
    const desc = descParts.join(' — ').trim();

    if (desc.length >= 6) {
      const req = extractRequisitesFromFreeText(desc, reportingYear);
      let effectiveAmt = amount;
      let amountNote: string | undefined;
      if (effectiveAmt < 0.01 && req.multiSumTotal && req.multiSumTotal > 0) {
        effectiveAmt = req.multiSumTotal;
        amountNote = req.multiSumNote;
      } else if (effectiveAmt < 0.01 && req.quantity && req.unitPrice) {
        effectiveAmt = Math.round((req.quantity * req.unitPrice + Number.EPSILON) * 100) / 100;
        amountNote = `Рассчитано из текста: ${req.quantity} × ${req.unitPrice.toFixed(2)} ₽ = ${effectiveAmt.toFixed(2)} ₽`;
      } else if (effectiveAmt < 0.01 && !isPureHrOrPolicyOrWritNoAmountText(desc)) {
        const parsedInline = extractSafeInlineMonetaryAmount(desc);
        if (parsedInline > 0) {
          effectiveAmt = parsedInline;
        }
      }
      if (isPureHrOrPolicyOrWritNoAmountText(desc)) {
        effectiveAmt = 0;
      }

      const inferredRowVat = inferVatFromTextAndCell(desc);
      const isNonPostingHeaderless = isNonPostingManagementOrPolicyText(desc);

      drafts.push({
        rowKey: `${fileIndex}_${sheetName}_${r + 1}`,
        sourceFileName: fileName,
        date: rowDate || lastValidDate,
        docNumber: req.docNumber || (/^\d{1,3}$/.test((fmtRow[0] ?? '').trim()) ? fmtRow[0].trim() : ''),
        description: desc,
        amount: effectiveAmt,
        vatRate: inferredRowVat.vatRate,
        vatRule: inferredRowVat.vatRule,
        needsAmount: !isNonPostingHeaderless && effectiveAmt < 0.01 ? true : undefined,
        amountCalculationNote: amountNote,
        quantity: req.quantity,
        unitPrice: req.unitPrice,
        nomenclatureName: req.nomenclatureHint,
        nomenclatureGroupHint: req.productionObjectHint,
        employeeName: req.employeeHint,
        employeePosition: req.employeePositionHint,
        monthlySalary: req.monthlySalaryHint,
        usefulLifeMonths: req.usefulLifeMonthsHint,
        alimonyRecipientName: req.alimonyRecipientHint,
        alimonyRecipientInn: req.alimonyRecipientHint ? req.inn || undefined : undefined,
        alimonyRatePercent: req.alimonyRatePercentHint,
        alimonyShareLabel: req.alimonyShareLabelHint,
        alimonyFixedAmount: req.alimonyFixedAmountHint,
        financialNotesSummary: req.financialNotesSummaryHint,
        financialNotesList: req.financialNotesListHint,
        periodicPaymentAmount: req.periodicPaymentAmountHint,
        interestRatePercent: req.interestRatePercentHint,
        counterpartyName: req.counterparty,
        counterpartyInn: req.inn,
        counterpartyKpp: req.kpp,
        counterpartyBankAccount: req.bankAccount || undefined,
        counterpartyBik: req.bik || undefined,
        counterpartyBankName: req.bankName || undefined,
        counterpartyCorrAccount: req.corrAccount || undefined,
        counterpartySource:
          req.inn.length === 10 || req.inn.length === 12 ? 'excel_explicit' : undefined,
        organizationBik: sheetDefaults.defaultBik,
        organizationBankName: sheetDefaults.defaultBankName,
        organizationBankAccount: sheetDefaults.orgBankAccount || undefined,
        contractNumber: req.contractNumber || undefined,
        contractDate: req.contractDate || undefined,
        explicitCorrespondences: req.explicitCorrespondences?.length
          ? req.explicitCorrespondences
          : undefined,
      });
    }
  }

  return { drafts, skipped, sheetDefaults };
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

export function parseFreeTextOrDelimitedOperations(
  text: string,
  fileName: string,
  db1C: Database1CSnapshot | null,
  options?: { reportingYear?: number; fileIndex?: number }
): RawDraftOperationInput[] {
  if (/1CClientBankExchange|СекцияДокумент\s*=/i.test(text)) {
    return parse1CClientBankExchange(text, fileName, db1C, options);
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  const effYear = options?.reportingYear ?? DEFAULT_REPORTING_YEAR;
  const effFileIdx = options?.fileIndex ?? 0;

  const sampleLines = lines.slice(0, 5);
  const countChar = (ch: string) =>
    sampleLines.reduce((acc, l) => acc + (l.split(ch).length - 1), 0);

  const tabCount = countChar('\t');
  const semiCount = countChar(';');
  const commaCount = countChar(',');

  if (tabCount >= sampleLines.length) {
    const matrix = text
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .map((l) => l.split('\t').map((c) => c.trim()));
    const parsed = parseRowsMatrixDetailed({
      rawMatrix: matrix,
      formattedMatrix: matrix,
      fileName,
      fileIndex: effFileIdx,
      sheetName: 'TSV',
      reportingYear: effYear,
    });
    if (parsed.drafts.length > 0) return parsed.drafts;
  }

  if (semiCount >= sampleLines.length * 2) {
    const matrix = lines.map((l) => splitDelimitedLine(l, ';'));
    const parsed = parseRowsMatrixDetailed({
      rawMatrix: matrix,
      formattedMatrix: matrix,
      fileName,
      fileIndex: effFileIdx,
      sheetName: 'CSV',
      reportingYear: effYear,
    });
    if (parsed.drafts.length > 0) return parsed.drafts;
  }

  if (lines.length >= 2 && commaCount >= sampleLines.length * 3) {
    const matrix = lines.map((l) => splitDelimitedLine(l, ','));
    const parsed = parseRowsMatrixDetailed({
      rawMatrix: matrix,
      formattedMatrix: matrix,
      fileName,
      fileIndex: effFileIdx,
      sheetName: 'CSV',
      reportingYear: effYear,
    });
    if (parsed.drafts.length > 0) return parsed.drafts;
  }

  // Parse free-form / numbered / tab-pasted Russian accounting operation lines
  const drafts: RawDraftOperationInput[] = [];
  let lastLineDate = options?.reportingYear
    ? `${options.reportingYear}-01-01`
    : db1C?.periodStart ?? `${DEFAULT_REPORTING_YEAR}-01-01`;

  lines.forEach((rawLine, lineIdx) => {
    const tabParts = rawLine.includes('\t')
      ? rawLine.split('\t').map((p) => p.trim()).filter(Boolean)
      : null;

    let trailingTabAmount = 0;
    let cleanedLineText = rawLine;
    if (tabParts && tabParts.length >= 2) {
      const lastCell = tabParts[tabParts.length - 1];
      const digitsOnly = lastCell.replace(/\D/g, '');
      if (
        /^[-+]?\d[\d\s\u00A0]*(?:[.,]\d{1,2})?(?:\s*(?:₽|руб\.?|р\.?))?$/iu.test(lastCell) &&
        digitsOnly.length <= 15 &&
        digitsOnly.length !== 20
      ) {
        trailingTabAmount = Math.abs(parseRussianNumber(lastCell));
      }
      // Build clean description without pure-date first column or pure-amount last column
      const descParts = tabParts.filter((cell, idx) => {
        if (idx === 0 && /^\d{1,2}[./]\d{1,2}[./]\d{2,4}$|^\d{4}-\d{2}-\d{2}$/.test(cell)) {
          return false;
        }
        if (idx === tabParts.length - 1 && trailingTabAmount > 0) {
          return false;
        }
        return true;
      });
      if (descParts.length > 0) {
        cleanedLineText = descParts.join(' ');
      }
    }

    const line = cleanedLineText
      .replace(/^(?!\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?)\d+[.)]\s+/, '')
      .trim();
    if (line.length < 8) return;

    const dateSource = tabParts ? rawLine : line;
    const dateMatch = dateSource.match(
      /(\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{4}-\d{2}-\d{2}|\b\d{1,2}\s+(?:янв|фев|мар|апр|ма[йя]|июн|июл|авг|сен|окт|ноя|дек)[а-яё.]*)/iu
    );
    let date = '';
    if (dateMatch) {
      date = options?.reportingYear
        ? normalizeOperationDateToReportingYear(dateMatch[1], options.reportingYear)
        : normalizeDateISO(dateMatch[1]) ||
          normalizeOperationDateToReportingYear(dateMatch[1], DEFAULT_REPORTING_YEAR);
    }
    if (date) {
      lastLineDate = date;
    } else {
      date = lastLineDate;
    }

    const req = extractRequisitesFromFreeText(line, options?.reportingYear);

    const isNonPostingLine = isNonPostingManagementOrPolicyText(line);
    let amount = trailingTabAmount;
    let lineAmountNote: string | undefined;
    const isPureNoAmtLine = isPureHrOrPolicyOrWritNoAmountText(line);
    if (isPureNoAmtLine) {
      amount = 0;
    } else if (amount <= 0) {
      if (req.multiSumTotal && req.multiSumTotal > 0) {
        amount = req.multiSumTotal;
        lineAmountNote = req.multiSumNote;
      } else if (req.quantity && req.unitPrice && req.quantity > 0 && req.unitPrice > 0) {
        amount = Math.round((req.quantity * req.unitPrice + Number.EPSILON) * 100) / 100;
      } else {
        const safeAmt = extractSafeInlineMonetaryAmount(line);
        if (safeAmt > 0) {
          amount = safeAmt;
        }
      }
    }

    const looksLikeAccountingOp =
      amount > 0 ||
      isNonPostingLine ||
      Boolean(req.monthlySalaryHint) ||
      Boolean(req.alimonyRecipientHint) ||
      Boolean(req.periodicPaymentAmountHint) ||
      Boolean(req.explicitCorrespondences?.length) ||
      /перечислен|поступил|оплачен|реализован|отгружен|начислен|выда[лн]|выплат|уплат|списан|принят|при[её]м\s+на\s+работу|оформлен\p{L}*\s+в\s+штат|оказан|передан|отпущен|израсходован|введ[её]н|выпущен|оприходован|перемещ|снят|внесен|закрыт|амортизац|приобретен|исполнительн\p{L}*\s+лист|вексел|заключен\p{L}*\s+договор|подписан\p{L}*\s+договор|сч[её]т\s+на\s+оплат|учетн\p{L}*\s+политик|лимит\s+(?:остатка\s+)?касс|индоссирован|погашен|выбыл|ликвидирован|продан|за[её]м|процент|вычет\p{L}*\s+ндс|уставн\p{L}*\s+капитал|дивиденд|нематериальн|(?:^|[^\p{L}])нма(?=$|[^\p{L}])|инвентаризац|недостач|излишк|эквайринг|аккредитив|депозит|(?:^|[^\p{L}])рбп(?=$|[^\p{L}])|будущ\p{L}*\s+период|сомнительн\p{L}*\s+долг|резерв|забаланс|арендован/iu.test(
        line
      );

    if (!looksLikeAccountingOp) return;

    const inferredLineVat = inferVatFromTextAndCell(line);

    drafts.push({
      rowKey: `txt_${fileName}_${lineIdx + 1}`,
      sourceFileName: fileName,
      date,
      docNumber: req.docNumber,
      description: line,
      amount,
      amountCalculationNote: lineAmountNote,
      vatRate: inferredLineVat.vatRate,
      vatRule: inferredLineVat.vatRule,
      needsAmount: !isNonPostingLine && amount <= 0 ? true : undefined,
      quantity: req.quantity,
      unitPrice: req.unitPrice,
      nomenclatureName: req.nomenclatureHint,
      nomenclatureGroupHint: req.productionObjectHint,
      employeeName: req.employeeHint,
      employeePosition: req.employeePositionHint,
      employeeHireStartDate: req.hireStartDateHint,
      monthlySalary: req.monthlySalaryHint,
      usefulLifeMonths: req.usefulLifeMonthsHint,
      alimonyRecipientName: req.alimonyRecipientHint,
      alimonyRecipientInn: req.alimonyRecipientHint ? req.inn || undefined : undefined,
      alimonyRatePercent: req.alimonyRatePercentHint,
      alimonyShareLabel: req.alimonyShareLabelHint,
      alimonyFixedAmount: req.alimonyFixedAmountHint,
      financialNotesSummary: req.financialNotesSummaryHint,
      financialNotesList: req.financialNotesListHint,
      periodicPaymentAmount: req.periodicPaymentAmountHint,
      interestRatePercent: req.interestRatePercentHint,
      counterpartyName: req.counterparty,
      counterpartyInn: req.inn,
      counterpartyKpp: req.kpp,
      counterpartyBankAccount: req.bankAccount || undefined,
      counterpartyBik: req.bik || undefined,
      counterpartyBankName: req.bankName || undefined,
      counterpartyCorrAccount: req.corrAccount || undefined,
      counterpartySource:
        req.inn.length === 10 || req.inn.length === 12 ? 'excel_explicit' : undefined,
      contractNumber: req.contractNumber || undefined,
      contractDate: req.contractDate || undefined,
      explicitCorrespondences: req.explicitCorrespondences?.length
        ? req.explicitCorrespondences
        : undefined,
    });
  });

  return drafts;
}

export function parseXml1CDocuments(
  xmlText: string,
  fileName: string,
  options?: { reportingYear?: number }
): RawDraftOperationInput[] {
  const drafts: RawDraftOperationInput[] = [];

  const getTag = (block: string, tagNames: string[]): string => {
    for (const tag of tagNames) {
      const re = new RegExp(`<(?:[\\w-]+:)?${tag}[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tag}>`, 'i');
      const m = block.match(re);
      if (m && m[1]) {
        const inner = m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        if (inner) return inner;
      }
    }
    return '';
  };

  const docRegex =
    /<(?:[\w-]+:)?(Документ\.[А-Яа-яЁёA-Za-z0-9_]+|Документ|DocumentObject\.[A-Za-z0-9_]+)(?=\s|>|\/)[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?\1>/gi;

  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = docRegex.exec(xmlText)) !== null) {
    idx++;
    const tagType = match[1];
    const body = match[2];

    const rawDate = getTag(body, ['Дата', 'ДатаДокумента', 'Date']);
    const date = options?.reportingYear
      ? normalizeOperationDateToReportingYear(rawDate, options.reportingYear)
      : normalizeDateISO(rawDate);
    const docNumber = getTag(body, ['Номер', 'НомерДокумента', 'Number']);
    const amount = parseRussianNumber(
      getTag(body, ['Сумма', 'СуммаДокумента', 'СуммаВзаиморасчетов', 'Amount'])
    );
    if (amount <= 0) continue;

    const cpBlockMatch = body.match(
      /<(?:[\w-]+:)?(Контрагент|Плательщик|Получатель|Поставщик|Покупатель)>([\s\S]*?)<\/(?:[\w-]+:)?\1>/i
    );
    const cpBlock = cpBlockMatch ? cpBlockMatch[2] : body;
    const cpName = getTag(cpBlock, ['Наименование', 'НаименованиеПолное', 'Name']);
    const cpInn = getTag(cpBlock, ['ИНН', 'INN']).replace(/\D/g, '');
    const cpKpp = getTag(cpBlock, ['КПП', 'KPP']).replace(/\D/g, '');

    const ctrBlockMatch = body.match(
      /<(?:[\w-]+:)?(Договор|ДоговорКонтрагента)>([\s\S]*?)<\/(?:[\w-]+:)?\1>/i
    );
    const ctrName = ctrBlockMatch
      ? getTag(ctrBlockMatch[2], ['Наименование', 'Номер'])
      : '';

    const comment =
      getTag(body, ['НазначениеПлатежа', 'Комментарий', 'Содержание']) ||
      `Документ XML (${tagType}) № ${docNumber}`;
    const vatSum = parseRussianNumber(getTag(body, ['СуммаНДС', 'НДС']));

    let directionHint: 'in' | 'out' | undefined;
    if (/СписаниеБезналичных|ПлатежноеПоручениеИсходящее|ВыдачаНаличных/i.test(tagType)) {
      directionHint = 'out';
    } else if (/ПоступлениеБезналичных|ПоступлениеНаРасчетныйСчет|ПоступлениеНаличных/i.test(tagType)) {
      directionHint = 'in';
    }

    const descriptionPrefix =
      /Реализация|АктВыполненныхРабот/i.test(tagType) && !/реализац/i.test(comment)
        ? `Реализация: ${comment}`
        : /ПоступлениеТоваров|ПоступлениеАкты/i.test(tagType) && !/поступлен/i.test(comment)
          ? `Поступление: ${comment}`
          : comment;

    drafts.push({
      rowKey: `xml_${fileName}_${idx}`,
      sourceFileName: fileName,
      date,
      docNumber,
      description: descriptionPrefix,
      amount,
      vatAmount: vatSum > 0 ? vatSum : undefined,
      counterpartyName: cpName,
      counterpartyInn: cpInn,
      counterpartyKpp: cpKpp,
      counterpartySource: cpInn.length === 10 || cpInn.length === 12 ? 'excel_explicit' : undefined,
      contractName: ctrName,
      directionHint,
      hasInvoiceSF: /СчетФактура|УПД/i.test(body),
    });
  }

  return drafts;
}

function parseJsonOperationsArray(
  raw: unknown,
  fileName: string,
  reportingYear: number
): RawDraftOperationInput[] {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'object' &&
        raw !== null &&
        Array.isArray((raw as Record<string, unknown>).operations)
      ? ((raw as Record<string, unknown>).operations as unknown[])
      : [];

  const drafts: RawDraftOperationInput[] = [];
  arr.forEach((item, idx) => {
    if (typeof item !== 'object' || item === null) return;
    const r = item as Record<string, unknown>;
    const amount = parseRussianNumber(
      r['Сумма'] ?? r['СуммаДокумента'] ?? r['amount'] ?? r['total']
    );
    const description = String(
      r['Содержание'] ?? r['НазначениеПлатежа'] ?? r['Описание'] ?? r['description'] ?? ''
    ).trim();
    if (amount <= 0 && !description) return;

    const rawDate = r['Дата'] ?? r['Период'] ?? r['date'] ?? '';
    const date = normalizeOperationDateToReportingYear(rawDate, reportingYear);
    const req = extractRequisitesFromFreeText(description, reportingYear);
    const cpInn =
      String(r['ИНН'] ?? r['counterpartyInn'] ?? '').replace(/\D/g, '') || req.inn;

    drafts.push({
      rowKey: `json_${fileName}_${idx + 1}`,
      sourceFileName: fileName,
      date,
      docNumber: String(r['Номер'] ?? r['docNumber'] ?? req.docNumber ?? '').trim(),
      description: description || 'Операция JSON',
      amount: Math.max(0, amount),
      needsAmount: amount <= 0 ? true : undefined,
      vatRate: r['СтавкаНДС'] !== undefined ? Number(r['СтавкаНДС']) : undefined,
      vatAmount: r['СуммаНДС'] !== undefined ? parseRussianNumber(r['СуммаНДС']) : undefined,
      counterpartyName:
        String(r['Контрагент'] ?? r['counterpartyName'] ?? r['counterparty'] ?? '').trim() ||
        req.counterparty,
      counterpartyInn: cpInn,
      counterpartyKpp:
        String(r['КПП'] ?? r['counterpartyKpp'] ?? '').replace(/\D/g, '') || req.kpp,
      counterpartyBankAccount: req.bankAccount || undefined,
      counterpartyBik: req.bik || undefined,
      counterpartySource: cpInn.length === 10 || cpInn.length === 12 ? 'excel_explicit' : undefined,
      contractName: String(r['Договор'] ?? r['contractName'] ?? '').trim(),
      nomenclatureName: String(r['Номенклатура'] ?? r['nomenclatureName'] ?? req.nomenclatureHint ?? '').trim(),
      nomenclatureGroupHint:
        String(r['НоменклатурнаяГруппа'] ?? r['Объект'] ?? req.productionObjectHint ?? '').trim() ||
        undefined,
      employeeName:
        String(r['Сотрудник'] ?? r['МОЛ'] ?? r['employeeName'] ?? req.employeeHint ?? '').trim() ||
        undefined,
      warehouseName: String(r['Склад'] ?? r['warehouseName'] ?? '').trim(),
      explicitDebit: normalizeAccountCode1C(String(r['Дебет'] ?? r['СчетДт'] ?? '')),
      explicitCredit: normalizeAccountCode1C(String(r['Кредит'] ?? r['СчетКт'] ?? '')),
      explicitCorrespondences: req.explicitCorrespondences?.length
        ? req.explicitCorrespondences
        : undefined,
    });
  });
  return drafts;
}

function expandWorksheetVerticalDateMerges(sheet: XLSX.WorkSheet, rawMatrix: unknown[][], fmtMatrix: string[][]): void {
  const merges = sheet['!merges'];
  if (!Array.isArray(merges) || merges.length === 0) return;

  for (const m of merges) {
    // Only propagate vertical 1-column merges (e.g. merged "Дата" cell across multiple operations on the same day)
    if (m.s.c === m.e.c && m.e.r > m.s.r) {
      const col = m.s.c;
      const topRaw = rawMatrix[m.s.r]?.[col];
      const topFmt = fmtMatrix[m.s.r]?.[col] ?? '';
      // Propagate only if top cell looks like a date/period (never duplicate monetary sums!)
      const looksLikeDate =
        topRaw instanceof Date ||
        Boolean(normalizeOperationDateToReportingYear(topRaw, DEFAULT_REPORTING_YEAR)) ||
        Boolean(normalizeOperationDateToReportingYear(topFmt, DEFAULT_REPORTING_YEAR));
      if (!looksLikeDate) continue;

      for (let r = m.s.r + 1; r <= m.e.r; r++) {
        if (Array.isArray(rawMatrix[r]) && (rawMatrix[r][col] === '' || rawMatrix[r][col] === undefined || rawMatrix[r][col] === null)) {
          rawMatrix[r][col] = topRaw;
        }
        if (Array.isArray(fmtMatrix[r]) && !fmtMatrix[r][col]) {
          fmtMatrix[r][col] = topFmt;
        }
      }
    }
  }
}

interface PreparedBatchDraftsBundle {
  reportingYear: number;
  workingDb: Database1CSnapshot | null;
  updatedDb1C: Database1CSnapshot | null;
  nonDbFiles: Array<{ file: BatchImportFileInput; fileIndex: number }>;
  indexedDrafts: Array<{ draft: RawDraftOperationInput; fIdx: number; origIdx: number }>;
  fileSummaries: BatchImportResult['fileSummaries'];
  allSkippedReasons: SkippedExcelRowReason[];
  errors: string[];
  detectedDefaultBik: string;
  detectedDefaultBankName: string;
  detectedDefaultCorr: string;
  collectedHeaderNotes: string[];
}

function prepareSortedBatchDrafts(
  files: BatchImportFileInput[],
  currentDb1C: Database1CSnapshot | null,
  reportingYear: number
): PreparedBatchDraftsBundle {
  let workingDb = currentDb1C;
  let updatedDb1C: Database1CSnapshot | null = null;
  const rawDraftsQueue: RawDraftOperationInput[] = [];
  const fileSummaries: BatchImportResult['fileSummaries'] = [];
  const errors: string[] = [];
  const allSkippedReasons: SkippedExcelRowReason[] = [];

  let detectedDefaultBik = DEFAULT_SBERBANK_BIK;
  let detectedDefaultBankName = DEFAULT_SBERBANK_NAME;
  let detectedDefaultCorr = DEFAULT_SBERBANK_CORR;
  const collectedHeaderNotes: string[] = [];

  // First pass: check if any uploaded file is a 1C JSON database export so subsequent files in the SAME batch bind against it
  const nonDbFiles: Array<{ file: BatchImportFileInput; fileIndex: number }> = [];
  files.forEach((file, idx) => {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    if (ext === 'json') {
      try {
        const text = decodeSmartText(file.buffer);
        const parsed = JSON.parse(text);
        if (isLikely1CDatabaseExport(parsed)) {
          const snapshot = normalize1CDatabaseExport(parsed, file.name);
          workingDb = snapshot;
          updatedDb1C = snapshot;
          if (snapshot.organization.bik) {
            detectedDefaultBik = snapshot.organization.bik;
            detectedDefaultBankName = snapshot.organization.bankName || detectedDefaultBankName;
          }
          fileSummaries.push({
            fileName: file.name,
            kind: '1c_db_json',
            parsedCount:
              snapshot.rawBalances.length + snapshot.postings.length + snapshot.documents.length,
            duplicatesCount: 0,
            notes: `База 1С загружена: ${snapshot.organization.name || 'Организация'}`,
          });
          return;
        }
      } catch (e) {
        errors.push(`${file.name}: ${e instanceof Error ? e.message : 'Ошибка чтения JSON'}`);
        return;
      }
    }
    nonDbFiles.push({ file, fileIndex: idx + 1 });
  });

  // Second pass: extract all operation rows from every file WITHOUT dropping empty-amount rows or deduplicating across files
  for (const { file, fileIndex } of nonDbFiles) {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    try {
      const fileDrafts: RawDraftOperationInput[] = [];

      if (ext === 'xlsx' || ext === 'xls' || ext === 'ods') {
        const wb = XLSX.read(file.buffer, { type: 'array', cellDates: false });
        for (const sheetName of wb.SheetNames) {
          const sheet = wb.Sheets[sheetName];
          const rawMatrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
            header: 1,
            raw: true,
            defval: '',
          });
          const formattedMatrix = XLSX.utils.sheet_to_json<string[]>(sheet, {
            header: 1,
            raw: false,
            defval: '',
          });

          expandWorksheetVerticalDateMerges(sheet, rawMatrix, formattedMatrix);

          const parsedSheet = parseRowsMatrixDetailed({
            rawMatrix,
            formattedMatrix,
            fileName: file.name,
            fileIndex,
            sheetName,
            reportingYear,
          });

          if (parsedSheet.sheetDefaults.defaultBik) {
            detectedDefaultBik = parsedSheet.sheetDefaults.defaultBik;
            detectedDefaultBankName = parsedSheet.sheetDefaults.defaultBankName;
            detectedDefaultCorr = parsedSheet.sheetDefaults.defaultCorrAccount;
          }
          for (const note of parsedSheet.sheetDefaults.rawHeaderNotes) {
            if (!collectedHeaderNotes.includes(note) && collectedHeaderNotes.length < 8) {
              collectedHeaderNotes.push(note);
            }
          }

          fileDrafts.push(...parsedSheet.drafts);
          allSkippedReasons.push(...parsedSheet.skipped);
        }
      } else if (ext === 'xml') {
        const xmlText = decodeSmartText(file.buffer);
        fileDrafts.push(...parseXml1CDocuments(xmlText, file.name, { reportingYear }));
      } else if (ext === 'json') {
        const jsonText = decodeSmartText(file.buffer);
        const parsed = JSON.parse(jsonText);
        fileDrafts.push(...parseJsonOperationsArray(parsed, file.name, reportingYear));
      } else {
        const text = decodeSmartText(file.buffer);
        fileDrafts.push(
          ...parseFreeTextOrDelimitedOperations(text, file.name, workingDb, {
            reportingYear,
            fileIndex,
          })
        );
      }

      rawDraftsQueue.push(...fileDrafts);
    } catch (e) {
      errors.push(`${file.name}: ${e instanceof Error ? e.message : 'Не удалось разобрать файл'}`);
    }
  }

  // Third pass: Stable chronological ordering across all uploaded files (date -> fileIndex -> rowOrder)
  const indexedDrafts = rawDraftsQueue.map((draft, origIdx) => {
    const m = (draft.rowKey ?? '').match(/^(\d+)_/);
    const fIdx = m ? Number(m[1]) : 999;
    return { draft, fIdx, origIdx };
  });
  indexedDrafts.sort((a, b) => {
    const dA = a.draft.date || '9999-12-31';
    const dB = b.draft.date || '9999-12-31';
    if (dA !== dB) return dA.localeCompare(dB);
    if (a.fIdx !== b.fIdx) return a.fIdx - b.fIdx;
    return a.origIdx - b.origIdx;
  });

  return {
    reportingYear,
    workingDb,
    updatedDb1C,
    nonDbFiles,
    indexedDrafts,
    fileSummaries,
    allSkippedReasons,
    errors,
    detectedDefaultBik,
    detectedDefaultBankName,
    detectedDefaultCorr,
    collectedHeaderNotes,
  };
}

function finalizeBatchResultFromGeneratedOps(
  bundle: PreparedBatchDraftsBundle,
  priorExistingOps: QueuedOperation[],
  rawGeneratedOperations: QueuedOperation[],
  aiMeta?: {
    usedAiParser?: boolean;
    aiFallbackTriggered?: boolean;
    aiFallbackReason?: string;
    aiWarnings?: string[];
  }
): BatchImportResult {
  const {
    reportingYear,
    workingDb,
    updatedDb1C,
    nonDbFiles,
    indexedDrafts,
    fileSummaries,
    allSkippedReasons,
    errors,
    detectedDefaultBik,
    detectedDefaultBankName,
    detectedDefaultCorr,
    collectedHeaderNotes,
  } = bundle;

  const allCombinedWithStep00 =
    rawGeneratedOperations.length > 0
      ? recalculateOperationsChronologically(
          [...priorExistingOps, ...rawGeneratedOperations],
          workingDb,
          { reportingYear, defaultBik: detectedDefaultBik }
        )
      : attachVirtualStateStep00ToOperations(
          [...priorExistingOps, ...rawGeneratedOperations],
          workingDb
        );
  const generatedOperations = allCombinedWithStep00.slice(priorExistingOps.length);
  const generatedByFileIndex = new Map<number, QueuedOperation[]>();

  indexedDrafts.forEach(({ fIdx }, idx) => {
    const op = generatedOperations[idx];
    if (op && fIdx > 0 && fIdx < 999) {
      const list = generatedByFileIndex.get(fIdx) ?? [];
      list.push(op);
      generatedByFileIndex.set(fIdx, list);
    }
  });

  for (const { file, fileIndex } of nonDbFiles) {
    const fileOps =
      generatedByFileIndex.get(fileIndex) ??
      generatedOperations.filter((o) => o.sourceFileName === file.name);
    const dupCount = fileOps.filter((o) => o.isDuplicateIn1C).length;
    const postingsInFile = fileOps.reduce((s, o) => s + o.entries.length, 0);
    fileSummaries.push({
      fileName: file.name,
      kind: 'operations',
      parsedCount: fileOps.length,
      duplicatesCount: dupCount,
      notes: `Импортировано операций: ${fileOps.length}, сформировано проводок: ${postingsInFile}`,
    });
  }

  const totalGeneratedPostings = generatedOperations.reduce(
    (sum, op) => sum + op.entries.length,
    0
  );

  const completenessStats: BatchImportCompletenessStats = {
    filesUploaded: nonDbFiles.length,
    excelOperationRowsTotal: generatedOperations.length + allSkippedReasons.length,
    importedOperationsCount: generatedOperations.length,
    generatedPostingsCount: totalGeneratedPostings,
    skippedRowsCount: allSkippedReasons.length,
    skippedReasons: allSkippedReasons,
    sheetDefaults: {
      defaultBik: detectedDefaultBik,
      defaultBankName: detectedDefaultBankName,
      defaultCorrAccount: detectedDefaultCorr,
      reportingYear,
      rawHeaderNotes: collectedHeaderNotes,
    },
  };

  return {
    updatedDb1C,
    operations: generatedOperations,
    fileSummaries,
    completenessStats,
    errors,
    ...aiMeta,
  };
}

function mapDraftToAiRowInput(
  draft: RawDraftOperationInput,
  rowIndex: number,
  reportingYear: number
): AiRawBatchRowInput {
  return {
    rowIndex,
    date: draft.date || `${reportingYear}-01-01`,
    docNumber: draft.docNumber || undefined,
    description: draft.description,
    rawExcelAmount:
      draft.rawExcelAmount !== undefined && draft.rawExcelAmount > 0
        ? draft.rawExcelAmount
        : draft.amount > 0
          ? draft.amount
          : 0,
    counterpartyCell: draft.counterpartyName || undefined,
    actionSequenceHint: draft.actionSequenceHint || undefined,
  };
}

export function processBatchFiles(
  files: BatchImportFileInput[],
  currentDb1C: Database1CSnapshot | null,
  options?: BatchImportOptions
): BatchImportResult {
  const reportingYear = options?.reportingYear ?? DEFAULT_REPORTING_YEAR;
  const bundle = prepareSortedBatchDrafts(files, currentDb1C, reportingYear);
  const priorExistingOps = options?.priorOperations ?? [];

  let runningVirtualState = createInitialVirtual1CState(bundle.workingDb);
  priorExistingOps.forEach((pOp, idx) => {
    if (pOp.includeInProcessing) {
      runningVirtualState = advanceVirtual1CStateWithOperation(runningVirtualState, pOp, idx + 1);
    }
  });

  const rawGeneratedOperations: QueuedOperation[] = [];
  bundle.indexedDrafts.forEach(({ draft }, globalIdx) => {
    const seqContext: BatchSequentialContext = {
      priorOperations: [...priorExistingOps, ...rawGeneratedOperations],
      virtualStateBefore: runningVirtualState,
      currentOpNumber: priorExistingOps.length + rawGeneratedOperations.length + 1,
      reportingYear,
      defaultBik: bundle.detectedDefaultBik,
      defaultBankName: bundle.detectedDefaultBankName,
      assumeInvoiceOnVatPurchase: true,
    };

    const deterministicId = `op-${reportingYear}-${globalIdx + 1}-${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    const op = bindAndGenerateOperation(draft, bundle.workingDb, deterministicId, seqContext);
    rawGeneratedOperations.push(op);
    if (op.includeInProcessing) {
      runningVirtualState = advanceVirtual1CStateWithOperation(
        runningVirtualState,
        op,
        priorExistingOps.length + rawGeneratedOperations.length
      );
    }
  });

  return finalizeBatchResultFromGeneratedOps(bundle, priorExistingOps, rawGeneratedOperations, {
    usedAiParser: false,
    aiFallbackTriggered: false,
  });
}

/**
 * Гибридный асинхронный конвейер (Слой 1: ИИ-главбух пачками по 30 строк со скользящим контекстом
 * + Слой 2: детерминированное математическое ядро 1С:БП 3.0 с бесшовным откатом на офлайн-парсер).
 */
export async function processBatchFilesAsync(
  files: BatchImportFileInput[],
  currentDb1C: Database1CSnapshot | null,
  options?: AsyncBatchImportOptions
): Promise<BatchImportResult> {
  const parserMode: ParserMode1C = options?.parserMode ?? 'offline';
  if (parserMode === 'offline') {
    return processBatchFiles(files, currentDb1C, options);
  }

  const reportingYear = options?.reportingYear ?? DEFAULT_REPORTING_YEAR;
  const bundle = prepareSortedBatchDrafts(files, currentDb1C, reportingYear);
  const priorExistingOps = options?.priorOperations ?? [];
  const totalRows = bundle.indexedDrafts.length;

  if (totalRows === 0) {
    return finalizeBatchResultFromGeneratedOps(bundle, priorExistingOps, [], {
      usedAiParser: false,
      aiFallbackTriggered: false,
    });
  }

  let runningVirtualState = createInitialVirtual1CState(bundle.workingDb);
  priorExistingOps.forEach((pOp, idx) => {
    if (pOp.includeInProcessing) {
      runningVirtualState = advanceVirtual1CStateWithOperation(runningVirtualState, pOp, idx + 1);
    }
  });

  const chunkSize = Math.max(5, Math.min(35, options?.aiChunkSize ?? DEFAULT_AI_BATCH_CHUNK_SIZE));
  const totalBatches = Math.ceil(totalRows / chunkSize);
  const rawGeneratedOperations: QueuedOperation[] = [];
  const aiWarnings: string[] = [];
  let usedAiParser = false;
  let aiFallbackTriggered = false;
  let aiFallbackReason: string | undefined;

  for (let batchIdx = 0; batchIdx < totalBatches; batchIdx++) {
    const startIdx = batchIdx * chunkSize;
    const endIdx = Math.min(totalRows, startIdx + chunkSize);
    const chunkItems = bundle.indexedDrafts.slice(startIdx, endIdx);

    options?.onAiBatchProgress?.({
      currentBatch: batchIdx + 1,
      totalBatches,
      processedRows: startIdx,
      totalRows,
    });

    let intentsMap = new Map<number, ParsedOperationIntent>();
    if (!aiFallbackTriggered) {
      const rollingContext = buildRollingContextFromVirtualState(runningVirtualState);
      const aiRows = chunkItems.map((item, localIdx) =>
        mapDraftToAiRowInput(item.draft, localIdx, reportingYear)
      );
      const chunkRes = await requestAiSemanticChunk({
        rows: aiRows,
        rollingContext,
        preferredProvider: options?.preferredLlmProvider,
        fetchImpl: options?.fetchImpl,
      });

      if (chunkRes.ok) {
        usedAiParser = true;
        intentsMap = chunkRes.intentsByRowIndex;
        if (chunkRes.warnings.length > 0) {
          aiWarnings.push(...chunkRes.warnings);
        }
      } else {
        aiFallbackTriggered = true;
        aiFallbackReason = chunkRes.error || 'Сервер ИИ недоступен, выполнен переход на офлайн-парсер';
      }
    }

    chunkItems.forEach(({ draft }, localIdx) => {
      const globalIdx = startIdx + localIdx;
      const intent = intentsMap.get(localIdx);
      const effectiveDraft = intent ? applyParsedIntentToDraft(draft, intent) : draft;

      const seqContext: BatchSequentialContext = {
        priorOperations: [...priorExistingOps, ...rawGeneratedOperations],
        virtualStateBefore: runningVirtualState,
        currentOpNumber: priorExistingOps.length + rawGeneratedOperations.length + 1,
        reportingYear,
        defaultBik: bundle.detectedDefaultBik,
        defaultBankName: bundle.detectedDefaultBankName,
        assumeInvoiceOnVatPurchase: true,
      };

      const deterministicId = `op-${reportingYear}-${globalIdx + 1}-${Math.random()
        .toString(36)
        .slice(2, 6)}`;
      const op = bindAndGenerateOperation(
        effectiveDraft,
        bundle.workingDb,
        deterministicId,
        seqContext
      );
      rawGeneratedOperations.push(op);
      if (op.includeInProcessing) {
        runningVirtualState = advanceVirtual1CStateWithOperation(
          runningVirtualState,
          op,
          priorExistingOps.length + rawGeneratedOperations.length
        );
      }
    });

    options?.onAiBatchProgress?.({
      currentBatch: batchIdx + 1,
      totalBatches,
      processedRows: endIdx,
      totalRows,
    });
  }

  return finalizeBatchResultFromGeneratedOps(bundle, priorExistingOps, rawGeneratedOperations, {
    usedAiParser,
    aiFallbackTriggered,
    aiFallbackReason,
    aiWarnings,
  });
}

/**
 * Точечный переразбор одной выбранной карточки операции через серверного ИИ-главбуха
 * с учётом актуального хронологического контекста всех предыдущих операций журнала.
 */
export async function reparseSingleOperationWithAI(params: {
  targetOpId: string;
  operations: QueuedOperation[];
  db1C: Database1CSnapshot | null;
  reportingYear?: number;
  preferredLlmProvider?: PreferredLlmProvider1C;
  fetchImpl?: AiBatchFetchFunction;
}): Promise<{
  ok: boolean;
  operations: QueuedOperation[];
  intent?: ParsedOperationIntent;
  error?: string;
}> {
  const { targetOpId, operations, db1C } = params;
  const reportingYear = params.reportingYear ?? DEFAULT_REPORTING_YEAR;
  const targetIdx = operations.findIndex((o) => o.id === targetOpId);
  if (targetIdx < 0) {
    return { ok: false, operations, error: 'Операция не найдена в журнале' };
  }

  const targetOp = operations[targetIdx];
  let virtualStateBefore = createInitialVirtual1CState(db1C);
  const priorOps = operations.slice(0, targetIdx);
  priorOps.forEach((pOp, idx) => {
    if (pOp.includeInProcessing) {
      virtualStateBefore = advanceVirtual1CStateWithOperation(virtualStateBefore, pOp, idx + 1);
    }
  });

  const rollingContext = buildRollingContextFromVirtualState(virtualStateBefore);

  const extracted = extractRequisitesFromFreeText(
    `${targetOp.description} ${targetOp.counterpartyName || ''} ${targetOp.contractName || ''}`,
    reportingYear,
    targetOp.rawExcelAmount ?? (targetOp.amount > 0 ? targetOp.amount : undefined)
  );

  const baseDraft: RawDraftOperationInput = {
    rowKey: targetOp.rowKey,
    sourceFileName: targetOp.sourceFileName,
    date: targetOp.date,
    docNumber: targetOp.docNumber,
    description: targetOp.description,
    amount: targetOp.rawExcelAmount ?? targetOp.amount,
    rawExcelAmount: targetOp.rawExcelAmount,
    vatRate: targetOp.vatRate,
    vatRule: targetOp.vatRule,
    quantity: targetOp.quantity ?? extracted.quantity,
    unitPrice: targetOp.unitPrice ?? extracted.unitPrice,
    counterpartyName: targetOp.counterpartyName || extracted.counterparty,
    counterpartyInn: targetOp.counterpartyInn || extracted.inn,
    counterpartyKpp: targetOp.counterpartyKpp || extracted.kpp,
    contractName: targetOp.contractName,
    contractNumber: targetOp.contractNumber || extracted.contractNumber,
    contractDate: targetOp.contractDate || extracted.contractDate,
    nomenclatureName: targetOp.nomenclatureName || extracted.nomenclatureHint,
    nomenclatureGroupHint: targetOp.nomenclatureGroupName || extracted.productionObjectHint,
    warehouseName: targetOp.warehouseName,
    expenseItemName: targetOp.expenseItemName,
    cashFlowItemName: targetOp.cashFlowItemName,
    employeeName: targetOp.employeeName || extracted.employeeHint,
    employeePosition: targetOp.employeePosition || extracted.employeePositionHint,
    employeeHireStartDate: targetOp.employeeHireStartDate || extracted.hireStartDateHint,
    monthlySalary: targetOp.monthlySalary ?? extracted.monthlySalaryHint,
    usefulLifeMonths: targetOp.usefulLifeMonths ?? extracted.usefulLifeMonthsHint,
    actionSequenceHint: targetOp.actionSequenceHint,
  };

  const singleRowInput = mapDraftToAiRowInput(baseDraft, 0, reportingYear);
  const res = await requestAiSemanticChunk({
    rows: [singleRowInput],
    rollingContext,
    preferredProvider: params.preferredLlmProvider,
    bypassCache: true,
    fetchImpl: params.fetchImpl,
  });

  const intent = res.intentsByRowIndex.get(0);
  if (!res.ok || !intent) {
    return {
      ok: false,
      operations,
      error: res.error || 'ИИ-главбух недоступен (проверьте серверные переменные GEMINI_API_KEY или LLM_BASE_URL)',
    };
  }

  const updatedDraft = applyParsedIntentToDraft(baseDraft, intent);
  const seqContext: BatchSequentialContext = {
    priorOperations: priorOps,
    virtualStateBefore,
    currentOpNumber: targetIdx + 1,
    reportingYear,
    defaultBik: targetOp.organizationBik || db1C?.organization.bik || DEFAULT_SBERBANK_BIK,
    defaultBankName:
      targetOp.organizationBankName || db1C?.organization.bankName || DEFAULT_SBERBANK_NAME,
    assumeInvoiceOnVatPurchase: true,
  };

  const reboundOp = bindAndGenerateOperation(updatedDraft, db1C, targetOp.id, seqContext);
  const mergedTarget: QueuedOperation = {
    ...reboundOp,
    id: targetOp.id,
    includeInProcessing: targetOp.includeInProcessing,
    sourceFileName: targetOp.sourceFileName,
    rowKey: targetOp.rowKey,
  };

  const nextOps = operations.map((op, i) => (i === targetIdx ? mergedTarget : op));
  const recalculated = recalculateOperationsChronologically(nextOps, db1C, {
    reportingYear,
  });

  return {
    ok: true,
    operations: recalculated,
    intent,
  };
}

