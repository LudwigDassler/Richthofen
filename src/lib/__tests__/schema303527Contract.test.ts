import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { processBatchFiles } from '../import1c/batchFileParser';
import { calculateOsvReport } from '../engine/osvCalculator';
import { autoFixAllBy1CDb } from '../engine/auditAndAutofix';
import {
  bindAndGenerateOperation,
  recalculateOperationsChronologically,
} from '../engine/postingEngine';
import { buildVirtual1CStateTimeline } from '../engine/virtual1CState';
import {
  build1CTransferPackage,
  generateBslLoader,
} from '../export1c';
import { QueuedOperation } from '@/types/accounting';

interface SchemaField {
  n: string;
  t: string[];
  f?: string;
}

interface SchemaDocInfo {
  exists: boolean;
  header?: SchemaField[];
  tables?: Record<string, SchemaField[]>;
}

interface SchemaMin303527 {
  configInfo: {
    name: string;
    version: string;
    compatibilityMode: string;
  };
  documents: Record<string, SchemaDocInfo>;
  enums: Record<string, string[]>;
  registers: Record<string, { exists?: boolean }>;
  catalogAnchors: Record<string, unknown>;
}

function readAssetBuffer(relPath: string): ArrayBuffer {
  const fullPath = path.resolve(process.cwd(), relPath);
  const buf = fs.readFileSync(fullPath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function resolve1CDocMetadataName(metaType1C: string): string {
  if (metaType1C === 'ПоступлениеНаличных') return 'ПриходныйКассовыйОрдер';
  if (metaType1C === 'ВыдачаНаличных') return 'РасходныйКассовыйОрдер';
  return metaType1C;
}

function getOperationKindEnumName(docSchema: SchemaDocInfo): string | null {
  const voField = docSchema.header?.find((f) => f.n === 'ВидОперации');
  const enumType = voField?.t?.find((t) => t.startsWith('Перечисление.'));
  return enumType ? enumType.replace(/^Перечисление\./, '') : null;
}

test('Strict 1-to-1 Contract Test against schema_min.json (БухгалтерияПредприятияУчебная 3.0.35.27, 8.3.4)', async () => {
  const schemaPath = path.resolve(process.cwd(), 'public/assets/aistudio/schema_min_dcab6c1a.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as SchemaMin303527;

  assert.equal(schema.configInfo.name, 'БухгалтерияПредприятияУчебная');
  assert.equal(schema.configInfo.version, '3.0.35.27');
  assert.equal(schema.configInfo.compatibilityMode, 'Версия8_3_4');
  assert.equal(schema.documents.ПоступлениеОС?.exists, false);
  assert.equal(schema.registers.ФИОФизЛиц?.exists, false);

  // 1. Build full April–December 2026 Package_1C.json from real user input files + Q4 operations
  const q1Input = { name: 'Хоз.csv', buffer: readAssetBuffer('public/assets/aistudio/____09f9d030.csv') };
  const q2Input = { name: 'Хоз(1).csv', buffer: readAssetBuffer('public/assets/aistudio/____1__443ffb42.csv') };
  const q3Input = { name: 'Хоз(2).csv', buffer: readAssetBuffer('public/assets/aistudio/____2__232e9040.csv') };
  const batch = await processBatchFiles([q1Input, q2Input, q3Input], null, { reportingYear: 2026 });

  const q4Ops: QueuedOperation[] = [
    {
      ...bindAndGenerateOperation(
        {
          sourceFileName: 'Хоз_Q4.csv',
          date: '2026-10-12',
          description: 'Возвращены бракованные материалы Плита ПВХ (2 шт.) поставщику ООО «Сбыт» по накладной возврата, в т.ч. НДС 20%',
          amount: 12000,
          vatRate: 20,
          vatAmount: 2000,
          vatRule: 'included',
          counterpartyName: 'ООО «Сбыт»',
        },
        null,
        'op-q4-ret-sup'
      ),
      docType1C: 'ВозвратТоваровПоставщику',
    },
    {
      ...bindAndGenerateOperation(
        {
          sourceFileName: 'Хоз_Q4.csv',
          date: '2026-10-20',
          description: 'Оформлен возврат товаров от покупателя ООО «Магнат» по накладной, в т.ч. НДС 20%',
          amount: 24000,
          vatRate: 20,
          vatAmount: 4000,
          vatRule: 'included',
          counterpartyName: 'ООО «Магнат»',
        },
        null,
        'op-q4-ret-buy'
      ),
      docType1C: 'ВозвратТоваровОтПокупателя',
    },
    {
      ...bindAndGenerateOperation(
        {
          sourceFileName: 'Хоз_Q4.csv',
          date: '2026-11-05',
          description: 'Проведен взаимозачет встречных требований (корректировка долга) с ООО «Сбыт» по акту взаимозачета',
          amount: 15000,
          vatRate: 0,
          vatAmount: 0,
          vatRule: 'none',
          counterpartyName: 'ООО «Сбыт»',
        },
        null,
        'op-q4-debt-adj'
      ),
      docType1C: 'КорректировкаДолга',
    },
    {
      ...bindAndGenerateOperation(
        {
          sourceFileName: 'Хоз_Q4.csv',
          date: '2026-11-18',
          description: 'По результатам инвентаризации списаны испорченные материалы (Клей, 1 кг) по акту списания ТМЦ',
          amount: 3500,
          vatRate: 0,
          vatAmount: 0,
          vatRule: 'none',
          categoryHint: 'inventory_result',
        },
        null,
        'op-q4-inv-wo'
      ),
      docType1C: 'СписаниеТоваров',
    },
    {
      ...bindAndGenerateOperation(
        {
          sourceFileName: 'Хоз_Q4.csv',
          date: '2026-12-10',
          description: 'Списан вследствие физического износа объект основных средств «Бытовка строительная» по акту списания ОС',
          amount: 120000,
          vatRate: 0,
          vatAmount: 0,
          vatRule: 'none',
          nomenclatureName: 'Бытовка строительная',
          categoryHint: 'os_disposal',
        },
        null,
        'op-q4-os-wo'
      ),
      docType1C: 'СписаниеОС',
    },
    {
      ...bindAndGenerateOperation(
        {
          sourceFileName: 'Хоз_Q4.csv',
          date: '2026-12-15',
          description: 'Приказ об увольнении по собственному желанию сотрудника Валеев В.В.',
          amount: 0,
          vatRate: 0,
          vatAmount: 0,
          vatRule: 'none',
          employeeName: 'Валеев В.В.',
          categoryHint: 'hr_hire',
        },
        null,
        'op-q4-hr-dismiss'
      ),
      docType1C: 'Увольнение',
    },
  ];

  const allOpsRaw = recalculateOperationsChronologically([...batch.operations, ...q4Ops], null, {
    reportingYear: 2026,
    calculationProfile: 'bp30_legacy_pre2023',
    monthlyProfitTax: true,
  });

  const fixed = autoFixAllBy1CDb({
    db1C: null,
    operations: allOpsRaw,
    calculateCurrentOsv: (ops, dateToOverride) =>
      calculateOsvReport({
        db1C: null,
        operations: ops,
        dateFrom: '2026-01-01',
        dateTo: dateToOverride || '2026-12-31',
        reportingYear: 2026,
        includeQueuedOperations: true,
      }),
    periodEndDate: '2026-12-31',
    reportingYear: 2026,
    calculationProfile: 'bp30_legacy_pre2023',
    monthlyProfitTax: true,
  });

  const aprDecOps = fixed.operations.filter((op) => op.date >= '2026-04-01' && op.date <= '2026-12-31');
  const { finalState } = buildVirtual1CStateTimeline(null, fixed.operations);
  const pkg = build1CTransferPackage(aprDecOps, null, finalState, {
    calculationProfile: 'bp30_legacy_pre2023',
    monthlyProfitTax: true,
  });

  const serializedPkg = JSON.stringify(pkg);
  const bsl = generateBslLoader({ defaultReportingYear: 2026 });

  // 2. Verify zero forbidden / non-existent 3.0.35.27 identifiers in both Package_1C.json and BSL
  const forbiddenInBoth = [
    'ПоступлениеОС',
    'ФИОФизЛиц',
    'УвольнениеИзОрганизации',
    'ЗаполнитьБанковскиеСчетаШапкиПоМетаданным',
    '68.90',
    '68.01.1',
    '68.01.2',
    '69.02.1',
    '69.02.2',
    '08.04.1',
    'bp30-release-final-v3',
    '23, 59, 59',
    '23:59:59',
  ];
  for (const token of forbiddenInBoth) {
    assert.equal(bsl.includes(token), false, `BSL must NOT contain forbidden token "${token}"`);
    assert.equal(serializedPkg.includes(token), false, `Package_1C.json must NOT contain forbidden token "${token}"`);
  }

  // 3. Verify every native document type and every operationKind1C in Package_1C.json against schema_min.json
  const STANDARD_WAREHOUSE_DOCS_OUTSIDE_SUBSET = new Set([
    'ПередачаМатериаловВЭксплуатацию',
    'СписаниеТоваров',
  ]);
  assert.ok(pkg.documents.length > 80, 'Expected full April–December 2026 document set');
  for (const doc of pkg.documents) {
    assert.ok(doc.date >= '2026-04-01', `Document ${doc.documentId} date ${doc.date} violates Q1 lock (< 2026-04-01)`);
    if (doc.executionStrategy === 'run_native_in_1c') continue;

    const resolvedMeta = resolve1CDocMetadataName(doc.metaType1C);
    const docSchema = schema.documents[resolvedMeta];
    assert.notEqual(
      docSchema?.exists,
      false,
      `Document metadata "${resolvedMeta}" (from ${doc.metaType1C}) is explicitly marked exists=false in 3.0.35.27`
    );
    assert.ok(
      (docSchema && docSchema.exists === true) || STANDARD_WAREHOUSE_DOCS_OUTSIDE_SUBSET.has(resolvedMeta),
      `Document metadata "${resolvedMeta}" (from ${doc.metaType1C}) is unknown in 3.0.35.27 contract`
    );

    const enumName = docSchema ? getOperationKindEnumName(docSchema) : null;
    const opKind = doc.header.operationKind1C;
    if (enumName && opKind) {
      const allowedValues = schema.enums[enumName];
      assert.ok(Array.isArray(allowedValues), `Missing enum ${enumName} in schema_min.json`);
      assert.ok(
        allowedValues.includes(opKind),
        `Document ${doc.documentId} (${doc.metaType1C} on ${doc.date}) has operationKind1C="${opKind}" which is NOT in Перечисление.${enumName}: [${allowedValues.join(', ')}]`
      );
    }

    if (doc.metaType1C === 'ПередачаМатериаловВЭксплуатацию' && doc.date === '2026-08-18') {
      assert.ok(doc.rows.length >= 2, '18.08 ПередачаМатериаловВЭксплуатацию must issue workwear to both Barankin and Petrov');
      const ptuAug17 = pkg.documents.find(
        (d) => d.metaType1C === 'ПоступлениеТоваровУслуг' && d.date === '2026-08-17' && d.rows.some((r) => r.account === '10.10')
      );
      assert.ok(ptuAug17, 'Expected 17.08 ПоступлениеТоваровУслуг on account 10.10');
      assert.equal(
        doc.rows[0].nomenclatureKey,
        ptuAug17.rows[0].nomenclatureKey,
        '18.08 ПередачаМатериаловВЭксплуатацию must share exact nomenclatureKey with 17.08 10.10 receipt'
      );
    }

    // Verify ПринятиеКУчетуОС carries 08.04 and nomenclatureName/Key for equipment commissioning
    if (doc.metaType1C === 'ПринятиеКУчетуОС') {
      assert.equal(doc.header.operationKind1C, 'Оборудование');
      assert.equal(doc.header.creditAccount, '08.04');
      assert.ok(doc.rows.length >= 1, `ПринятиеКУчетуОС on ${doc.date} must have >= 1 row`);
      assert.ok(doc.rows[0].nomenclatureName.length > 0, `ПринятиеКУчетуОС on ${doc.date} must carry equipment nomenclatureName`);
    }
  }

  // 4. Verify exact 3.0.35.27 header & tabular attribute names in BSL against schema_min.json
  const hasHeaderAttr = (docName: string, attrName: string): boolean =>
    Boolean(schema.documents[docName]?.header?.some((f) => f.n === attrName));
  const hasTableCol = (docName: string, tableName: string, colName: string): boolean =>
    Boolean(schema.documents[docName]?.tables?.[tableName]?.some((f) => f.n === colName));

  // 4.1 Bank & Cash documents (ПКО, РКО, СчетНаОплатуПокупателю)
  assert.equal(hasHeaderAttr('ПриходныйКассовыйОрдер', 'СубконтоКт1'), true);
  assert.equal(hasHeaderAttr('ПриходныйКассовыйОрдер', 'СчетБанка'), false);
  assert.equal(hasHeaderAttr('РасходныйКассовыйОрдер', 'СчетОрганизации'), true);
  assert.equal(hasHeaderAttr('РасходныйКассовыйОрдер', 'СубконтоДт1'), true);
  assert.equal(hasHeaderAttr('СчетНаОплатуПокупателю', 'СтруктурнаяЕдиница'), true);
  assert.equal(hasHeaderAttr('СчетНаОплатуПокупателю', 'БанковскийСчетОрганизации'), false);
  assert.equal(bsl.includes('"СчетБанка"'), false, 'ПКО does not have СчетБанка in 3.0.35.27');
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СтруктурнаяЕдиница",\s*БанкСчСчетПок\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СчетОрганизации",\s*БанкСчетРКО\)/u);

  // 4.2 ПринятиеКУчетуОС & ПередачаОС & ПоступлениеДопРасходов
  assert.equal(hasHeaderAttr('ПринятиеКУчетуОС', 'Номенклатура'), true);
  assert.equal(hasHeaderAttr('ПринятиеКУчетуОС', 'СчетУчетаВнеоборотногоАктива'), true);
  assert.equal(hasHeaderAttr('ПринятиеКУчетуОС', 'МОЛБУ'), true);
  assert.equal(hasHeaderAttr('ПринятиеКУчетуОС', 'НачислятьАмортизациюБУ'), true);
  assert.equal(hasHeaderAttr('ПринятиеКУчетуОС', 'НачислятьАмортизациюНУ'), true);
  assert.equal(hasTableCol('ПередачаОС', 'ОС', 'Субконто'), true);
  assert.equal(hasTableCol('ПередачаОС', 'ОС', 'СчетУчетаНДСПоРеализации'), true);
  assert.equal(hasHeaderAttr('ПередачаОС', 'ПравоСобственностиПереходитПослеГосРегистрации'), true);
  assert.equal(hasHeaderAttr('ПоступлениеДопРасходов', 'ВалютаДокумента'), true);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СчетУчетаВнеоборотногоАктива",\s*Сч0804ОС\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"МОЛБУ",\s*ФизЛицоМОЛ\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ТекОС,\s*"Субконто",\s*ПрочДохРасхОС\)/u);

  // 4.3 VAT Invoices & Month-End ФормированиеЗаписейКнигиПокупок
  assert.equal(hasHeaderAttr('СчетФактураПолученный', 'НДСПредъявленКВычету'), true);
  assert.equal(hasHeaderAttr('СчетФактураВыданный', 'Выставлен'), true);
  assert.equal(hasTableCol('ФормированиеЗаписейКнигиПокупок', 'ВычетПоПриобретеннымЦенностям', 'СчетФактура'), true);
  assert.equal(hasTableCol('ФормированиеЗаписейКнигиПокупок', 'НДСсАвансов', 'ВозвратАвансовПолученных'), true);
  assert.match(bsl, /УстановитьЕслиЕсть\(СФПол,\s*"НДСПредъявленКВычету",\s*Ложь\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(СФВыд,\s*"Выставлен",\s*Ложь\)/u);
  assert.match(bsl, /ДокКП\.ВычетПоПриобретеннымЦенностям\.Добавить\(\)/u);
  assert.match(bsl, /ДокКП\.НДСсАвансов\.Добавить\(\)/u);

  // 4.4 Native НачислениеЗарплаты with all 7 tables from schema_min.json
  const payrollTables = [
    'Сотрудники',
    'ФизическиеЛица',
    'Начисления',
    'НДФЛ',
    'ПримененныеВычетыНаДетейИИмущественные',
    'Удержания',
    'Взносы',
  ];
  for (const tbl of payrollTables) {
    assert.ok(schema.documents.НачислениеЗарплаты.tables?.[tbl], `Expected table ${tbl} in НачислениеЗарплаты schema`);
  }
  assert.equal(hasHeaderAttr('НачислениеЗарплаты', 'Начислено'), true);
  assert.equal(hasHeaderAttr('НачислениеЗарплаты', 'Удержано'), true);
  assert.match(bsl, /ЭтотОбъект\["ПропускатьНачислениеЗарплаты"\]\s*=\s*Ложь/u);
  assert.match(bsl, /ДокОбъект\.Сотрудники\.Добавить\(\)/u);
  assert.match(bsl, /ДокОбъект\.ФизическиеЛица\.Добавить\(\)/u);
  assert.match(bsl, /ДокОбъект\.Начисления\.Добавить\(\)/u);
  assert.match(bsl, /ДокОбъект\.НДФЛ\.Добавить\(\)/u);
  assert.match(bsl, /ДокОбъект\.Удержания\.Добавить\(\)/u);
  assert.match(bsl, /ДокОбъект\.Взносы\.Добавить\(\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"Начислено",\s*ИтогНачислено\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"Удержано",\s*ИтогУдержано\)/u);

  // 4.5 Build stamp in form log ONLY & Stealth Mode (Комментарий = "")
  assert.equal(bsl.includes('bp30-schema-303527-v5'), false, 'Old v5 stamp must not remain in BSL');
  const stampLines = bsl.split('\n').filter((line) => line.includes('bp30-schema-303527-v6'));
  assert.ok(stampLines.length >= 1, 'Build stamp bp30-schema-303527-v6 must appear in form log');
  for (const sLine of stampLines) {
    assert.match(
      sLine,
      /ЛогЗагрузки|ДобавитьСтрокуЛога/u,
      `Build stamp must appear ONLY in form log, never in 1C DB fields: ${sLine}`
    );
  }
  assert.equal(serializedPkg.includes('bp30-schema-303527-v6'), false, 'Package_1C.json must never contain build stamp');
  assert.equal(/УстановитьЕслиЕсть\([^,]+,\s*"Комментарий",\s*"[^"]+"/u.test(bsl), false, 'Never write non-empty string literals into Комментарий');

  // 4.6 Compatibility 8.3.4 & Balanced BSL AST blocks + zero Пока loops + zero constructor chains
  const cleanBsl = bsl
    .split('\n')
    .map((line) => (line.trimStart().startsWith('//') ? '' : line.replace(/"(?:""|[^"])*"/g, '""').replace(/\/\/.*$/, '')))
    .join('\n');
  const countKw = (kw: string) =>
    Array.from(cleanBsl.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_])${kw}(?![\\p{L}\\p{N}_])`, 'giu'))).length;
  assert.equal(countKw('Процедура'), countKw('КонецПроцедуры'));
  assert.equal(countKw('Функция'), countKw('КонецФункции'));
  assert.equal(countKw('Если'), countKw('КонецЕсли'));
  assert.equal(countKw('Цикл'), countKw('КонецЦикла'));
  assert.equal(countKw('Попытка'), countKw('КонецПопытки'));
  assert.equal(countKw('Пока'), 0, 'Zero Пока loops allowed');
  assert.equal(bsl.includes('.Выбрать('), false, 'Zero .Выбрать() calls allowed in BSL');
  assert.equal(/\(\s*Новый\s+[^)]+\)\s*\./u.test(cleanBsl), false, 'Zero (Новый ...).Метод() chains allowed in 8.3.4');
  assert.equal(/Новый\s+[\p{L}\p{N}_]+\s*\([^)]*\)\s*\./u.test(cleanBsl), false, 'Zero Новый Тип(...).Метод() chains allowed in 8.3.4');
  assert.equal(/СтрРазделить\(|СтрСоединить\(|Асинх\s/u.test(cleanBsl), false, 'Must preserve 8.3.4 compatibility (no 8.3.6+ built-ins)');

  // =========================================================================
  // 5. v6 Month-Closing Guarantee Blocks (Blocks 1–5)
  // =========================================================================

  // 5.1 Block 1 — Catalog Auto-Healer Before Loading (СтатьиЗатрат ВидРасходовНУ + Service Nomenclature folder "Услуги" + ZERO ТранспортныеРасходы assignment)
  assert.match(bsl, /Функция\s+ВылечитьСправочникСтатьиЗатратПередЗагрузкой\(/u);
  assert.match(bsl, /Функция\s+ЕстьПроводкиПоСчету4401\(/u);
  assert.match(bsl, /Функция\s+ОпределитьВидРасходовНУПоНаименованию\(/u);
  assert.match(bsl, /ВидДеятельностиДляНалоговогоУчетаЗатрат/u);
  assert.match(bsl, /Перечисления\.ВидыРасходовНУ\.ПрочиеРасходы/u);
  assert.match(bsl, /Функция\s+НайтиИлиСоздатьГруппуУслугиНоменклатуры\(\)/u);
  assert.match(bsl, /Функция\s+ГарантироватьНоменклатуруУслуги\(/u);
  assert.match(bsl, /Справочники\.Номенклатура\.СоздатьГруппу\(\)/u);

  // Strict guarantee: ВидыРасходовНУ.ТранспортныеРасходы is NEVER returned or assigned when creating/healing СтатьиЗатрат,
  // and IS detected + healed by ВылечитьСправочникСтатьиЗатратПередЗагрузкой / НайтиИлиСоздатьСтатьюЗатрат + audited in ПроверитьГотовностьКЗакрытиюМесяца
  const mapNuIdx = bsl.indexOf('Функция ОпределитьВидРасходовНУПоНаименованию(');
  const mapNuBody = bsl.slice(mapNuIdx, bsl.indexOf('КонецФункции', mapNuIdx));
  assert.equal(
    mapNuBody.includes('ТранспортныеРасходы'),
    false,
    'ОпределитьВидРасходовНУПоНаименованию must NEVER return ТранспортныеРасходы'
  );
  assert.match(mapNuBody, /Найти\(НРегСт,\s*"материал"\)\s*>\s*0[\s\S]*?Возврат\s+Перечисления\.ВидыРасходовНУ\.МатериальныеРасходы/u);
  assert.match(mapNuBody, /Найти\(НРегСт,\s*"доставк"\)\s*>\s*0\s+Или\s+Найти\(НРегСт,\s*"транспорт"\)\s*>\s*0[\s\S]*?Возврат\s+Перечисления\.ВидыРасходовНУ\.ПрочиеРасходы/u);

  const transpLines = bsl.split('\n').filter((line) => line.includes('ТранспортныеРасходы') && !line.trimStart().startsWith('//'));
  assert.ok(transpLines.length >= 3, 'BSL must contain read/comparison checks for existing ТранспортныеРасходы items');
  for (const tLine of transpLines) {
    assert.equal(
      /Возврат[^\n]*ТранспортныеРасходы|УстановитьЕслиЕсть\([^\n]*ТранспортныеРасходы|\.ВидРасходовНУ\s*=\s*Перечисления\.ВидыРасходовНУ\.ТранспортныеРасходы\s*;/u.test(tLine),
      false,
      `BSL must NEVER assign ВидыРасходовНУ.ТранспортныеРасходы: ${tLine}`
    );
    assert.match(
      tLine,
      /ЗНАЧЕНИЕ\(Перечисление\.ВидыРасходовНУ\.ТранспортныеРасходы\)|=\s*Перечисления\.ВидыРасходовНУ\.ТранспортныеРасходы\s+(И|Тогда)/u,
      `Every ТранспортныеРасходы reference in BSL must be a read-only predicate: ${tLine}`
    );
  }
  assert.match(bsl, /СЗ\.ВидРасходовНУ = ЗНАЧЕНИЕ\(Перечисление\.ВидыРасходовНУ\.ТранспортныеРасходы\)/u);
  assert.match(bsl, /СтрЛек\.ВидРасходовНУ = Перечисления\.ВидыРасходовНУ\.ТранспортныеРасходы И НЕ ЕстьСчет4401/u);
  assert.match(bsl, /\[АУДИТ ЗАКРЫТИЯ\] ОШИБКА: транспортные расходы на производственном счете/u);

  // 5.2 Block 2 — Ironclad Analytics on 20.01, 23, 25, 26, 44.01, 44.02 + Monthly NomenclatureGroup Sync
  assert.equal(hasHeaderAttr('ТребованиеНакладная', 'СчетаУчетаЗатратВТаблице'), true);
  assert.equal(hasTableCol('ТребованиеНакладная', 'Материалы', 'ОтражениеВУСН'), true);
  assert.equal(hasTableCol('ПоступлениеТоваровУслуг', 'Услуги', 'ОтражениеВУСН'), true);
  assert.equal(hasTableCol('АвансовыйОтчет', 'Прочее', 'ОтражениеВУСН'), true);
  assert.equal(bsl.includes('ОтражениеРасходовВУСН'), false, 'Non-existent ОтражениеРасходовВУСН must never appear in 3.0.35.27 BSL');
  assert.match(bsl, /Перечисления\.ОтражениеВУСН\.Принимаются/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СчетаУчетаЗатратВТаблице",\s*Истина\)/u);
  assert.match(bsl, /"Списание материалов"/u);
  assert.match(bsl, /Процедура\s+ЗаполнитьСубконтоСтрокиУслугПТУ\(/u);
  assert.match(bsl, /Функция\s+ОпределитьСогласованнуюНоменклатурнуюГруппуМесяца\(/u);

  // Verify April 2026 Package_1C.json synchronizes 20.01 direct costs and 90.01.1 revenue on the same monthly nomenclatureGroup
  const aprilSalesDocs = pkg.documents.filter(
    (d) => d.date >= '2026-04-01' && d.date <= '2026-04-30' && d.metaType1C === 'РеализацияТоваровУслуг'
  );
  assert.ok(aprilSalesDocs.length >= 1, 'Expected April 2026 РеализацияТоваровУслуг');
  const aprilTargetNg = aprilSalesDocs[0].rows[0]?.nomenclatureGroup || '';
  assert.equal(aprilTargetNg, 'Реконструкция кровли', 'April 2026 revenue nomenclatureGroup must be Реконструкция кровли');
  const april2001Docs = pkg.documents.filter(
    (d) =>
      d.date >= '2026-04-01' &&
      d.date <= '2026-04-30' &&
      d.executionStrategy === 'native' &&
      (d.header.debitAccount === '20.01' || d.rows.some((r) => r.costAccount === '20.01' || r.account === '20.01'))
  );
  assert.ok(april2001Docs.length >= 1, 'Expected April 2026 native 20.01 cost documents');
  for (const d20 of april2001Docs) {
    for (const r of d20.rows) {
      if (r.costAccount === '20.01' || r.account === '20.01') {
        assert.equal(
          r.nomenclatureGroup,
          aprilTargetNg,
          `April 20.01 row in ${d20.metaType1C} (${d20.date}) must synchronize nomenclatureGroup="${aprilTargetNg}"`
        );
      }
    }
  }
  for (const tn of pkg.documents.filter((d) => d.metaType1C === 'ТребованиеНакладная')) {
    for (const r of tn.rows) {
      assert.ok(r.expenseItem && r.expenseItem.length > 0, `ТребованиеНакладная row on ${tn.date} must specify expenseItem`);
      assert.ok(r.nomenclatureGroup && r.nomenclatureGroup.length > 0, `ТребованиеНакладная row on ${tn.date} must specify nomenclatureGroup`);
    }
  }

  // 5.3 Block 3 — Reference ОперацияБух (76.09 -> 91.01) & ПоступлениеНаРасчетныйСчет (51 <- 76.09) for Promissory Note Interest
  assert.match(bsl, /Функция\s+НайтиКонтрагентаИДоговорВекселя\(/u);
  assert.match(bsl, /Функция\s+НайтиСтатьюПрочиеВнереализационныеДоходыРасходыНУ\(/u);
  assert.match(bsl, /"00-000020"/u);
  assert.match(bsl, /ИнфоВексБанк\s*=\s*НайтиКонтрагентаИДоговорВекселя\(/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СубконтоКт1",\s*КонтрСсылка\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СубконтоКт2",\s*ДогСсылка\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СубконтоКт3",\s*Неопределено\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"Субконто"\s*\+\s*ПрефиксСтороны\s*\+\s*"1",\s*Неопределено\)/u);

  // 5.4 Block 4 — Ironclad Purchase Book Timing (18:00:00) & Read-Only Pre-Closing Diagnostics (Button 3)
  const slotFnIdx = bsl.indexOf('Функция ПолучитьДатуВремяСлотаДокумента(');
  const slotFnBody = bsl.slice(slotFnIdx, bsl.indexOf('КонецФункции', slotFnIdx));
  assert.match(
    slotFnBody,
    /ВидСтр\s*=\s*"ФормированиеЗаписейКнигиПокупок"[\s\S]*?Возврат\s+Дата\(ГД,\s*МД,\s*ДД,\s*18,\s*0,\s*0\)/u,
    'ФормированиеЗаписейКнигиПокупок slot must be 18:00:00 (after 14:00 sales, 15:00 SF, 17:00 WIP/manual ops)'
  );
  assert.match(
    bsl,
    /ДатаСлотКП\s*=\s*Дата\(Год\(КонМесКП\),\s*Месяц\(КонМесКП\),\s*День\(КонМесКП\),\s*18,\s*0,\s*0\)/u,
    'СоздатьФормированиеЗаписейКнигиПокупокЗаМесяц must stamp 18:00:00 on the last day of the month'
  );
  assert.match(bsl, /3\. Проверить ошибки закрытия месяца/u);
  assert.match(bsl, /Процедура\s+ПроверитьОшибкиЗакрытияМесяцаНаКлиенте\(Команда\)/u);
  assert.match(bsl, /Процедура\s+ПроверитьОшибкиЗакрытияМесяцаНаСервере\(\)/u);
  assert.match(bsl, /Функция\s+ПроверитьГотовностьКЗакрытиюМесяца\(ОргСсылка,\s*НачПериодаАудита,\s*КонПериодаАудита,\s*ПроверятьРеглОперации\s*=\s*Ложь\)/u);
  assert.match(bsl, /ИЗ РегистрБухгалтерии\.Хозрасчетный\.ДвиженияССубконто/u);
  assert.match(bsl, /\[АУДИТ ЗАКРЫТИЯ\]\s*OK/u);
  assert.match(bsl, /\[ЗАТРАТЫ 20\.01\]/u);
});
