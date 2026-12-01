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
  BSL_LOADER_BUILD_STAMP,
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

  // 4.5 Build stamp in form log ONLY & Clean Traceable Комментарий
  assert.equal(BSL_LOADER_BUILD_STAMP, 'bp30-schema-303527-v15.2');
  assert.equal(bsl.includes('bp30-schema-303527-v5'), false, 'Old v5 stamp must not remain in BSL');
  assert.equal(bsl.includes('bp30-schema-303527-v6'), false, 'Old v6 stamp must not remain in BSL');
  assert.equal(bsl.includes('bp30-schema-303527-v7'), false, 'Old v7 stamp must not remain in BSL');
  assert.equal(bsl.includes('bp30-schema-303527-v8'), false, 'Old v8 stamp must not remain in BSL');
  assert.equal(bsl.includes('bp30-schema-303527-v9'), false, 'Old v9 stamp must not remain in BSL');
  assert.equal(bsl.includes('bp30-schema-303527-v10'), false, 'Old v10 stamp must not remain in BSL');
  assert.equal(bsl.includes('bp30-schema-303527-v11'), false, 'Old v11 stamp must not remain in BSL');
  assert.equal(bsl.includes('bp30-schema-303527-v12'), false, 'Old v12 stamp must not remain in BSL');
  assert.equal(bsl.includes('bp30-schema-303527-v13'), false, 'Old v13 stamp must not remain in BSL');
  assert.equal(bsl.includes('bp30-schema-303527-v14'), false, 'Old v14 stamp must not remain in BSL');
  assert.equal(bsl.includes('bp30-schema-303527-v15.1'), false, 'Old v15.1 stamp must not remain in BSL');
  assert.equal(/bp30-schema-303527-v15(?!\.2)/u.test(bsl), false, 'Old v15.0/v15.1 stamp must not remain in BSL');
  const stampLines = bsl.split('\n').filter((line) => line.includes(BSL_LOADER_BUILD_STAMP));
  assert.ok(stampLines.length >= 1, `Build stamp ${BSL_LOADER_BUILD_STAMP} must appear in form log`);
  for (const sLine of stampLines) {
    assert.match(
      sLine,
      /ЛогЗагрузки|ДобавитьСтрокуЛога/u,
      `Build stamp must appear ONLY in form log, never in 1C DB fields: ${sLine}`
    );
  }
  assert.equal(serializedPkg.includes(BSL_LOADER_BUILD_STAMP), false, 'Package_1C.json must never contain v15.2 build stamp');
  assert.equal(serializedPkg.includes('bp30-schema-303527-v15'), false, 'Package_1C.json must never contain v15 build stamp');
  assert.equal(serializedPkg.includes('bp30-schema-303527-v14'), false, 'Package_1C.json must never contain v14 build stamp');
  assert.equal(serializedPkg.includes('bp30-schema-303527-v13'), false, 'Package_1C.json must never contain v13 build stamp');
  assert.equal(serializedPkg.includes('bp30-schema-303527-v12'), false, 'Package_1C.json must never contain v12 build stamp');
  assert.equal(serializedPkg.includes('bp30-schema-303527-v11'), false, 'Package_1C.json must never contain v11 build stamp');
  assert.equal(serializedPkg.includes('bp30-schema-303527-v10'), false, 'Package_1C.json must never contain v10 build stamp');
  assert.equal(serializedPkg.includes('bp30-schema-303527-v9'), false, 'Package_1C.json must never contain v9 build stamp');
  assert.equal(serializedPkg.includes('bp30-schema-303527-v8'), false, 'Package_1C.json must never contain v8 build stamp');
  assert.equal(serializedPkg.includes('bp30-schema-303527-v7'), false, 'Package_1C.json must never contain v7 build stamp');
  assert.equal(serializedPkg.includes('bp30-schema-303527-v6'), false, 'Package_1C.json must never contain v6 build stamp');
  assert.equal(/УстановитьЕслиЕсть\([^,]+,\s*"Комментарий",\s*"[^"]+"/u.test(bsl), false, 'Never write non-empty string literals into Комментарий');

  // 4.5b Q3 2026 (July–September, ops 1–90) package completeness check
  const q3Docs = pkg.documents.filter((d) => d.date >= '2026-07-01' && d.date <= '2026-09-30');
  assert.ok(q3Docs.length >= 65, `Expected complete Q3 2026 document set (>= 65 docs), got ${q3Docs.length}`);
  assert.ok(
    q3Docs.some(
      (d) =>
        d.date === '2026-09-01' &&
        d.metaType1C === 'ПринятиеКУчетуОС' &&
        d.rows.length === 2 &&
        d.header.assetReceiptWay1C === 'ВкладВУставныйКапитал'
    ),
    'Expected 01.09.2026 ПринятиеКУчетуОС with 2 Вагон-бытовка rows (ВкладВУставныйКапитал)'
  );
  for (const osDate of ['2026-07-19', '2026-08-03', '2026-08-12', '2026-09-12']) {
    assert.ok(
      q3Docs.some((d) => d.date === osDate && d.metaType1C === 'ПринятиеКУчетуОС'),
      `Expected ${osDate} ПринятиеКУчетуОС in Q3 2026`
    );
  }
  assert.ok(
    q3Docs.some(
      (d) =>
        d.date === '2026-09-20' &&
        (d.metaType1C === 'ВыдачаНаличных' || d.metaType1C === 'РасходныйКассовыйОрдер') &&
        Math.abs(d.header.amount - 38800) < 1
    ),
    'Expected 20.09.2026 cash RKO material aid 38,800 ₽'
  );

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
  // 5. Month-Closing Guarantee Blocks (Blocks 1–5)
  // =========================================================================

  // 5.1 Block 1 — Catalog Auto-Healer Before Loading (СтатьиЗатрат ВидРасходовНУ + Service Nomenclature folder "Услуги" + ZERO ТранспортныеРасходы assignment)
  assert.match(bsl, /Функция\s+ВылечитьСправочникСтатьиЗатратПередЗагрузкой\(/u);
  assert.equal(bsl.includes('ЕстьПроводкиПоСчету4401'), false, 'Obsolete ЕстьПроводкиПоСчету4401 must be removed');
  assert.match(bsl, /Функция\s+ОпределитьВидРасходовНУПоНаименованию\(/u);
  assert.match(bsl, /ВидДеятельностиДляНалоговогоУчетаЗатрат/u);
  assert.match(bsl, /Перечисления\.ВидыРасходовНУ\.ПрочиеРасходы/u);
  assert.match(bsl, /Функция\s+НайтиИлиСоздатьГруппуУслугиНоменклатуры\(\)/u);
  assert.match(bsl, /Функция\s+ГарантироватьНоменклатуруУслуги\(/u);
  assert.match(bsl, /Справочники\.Номенклатура\.СоздатьГруппу\(\)/u);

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
  assert.ok(transpLines.length >= 2, 'BSL must contain read/comparison checks for existing ТранспортныеРасходы items');
  for (const tLine of transpLines) {
    assert.equal(
      /Возврат[^\n]*ТранспортныеРасходы|УстановитьЕслиЕсть\([^\n]*ТранспортныеРасходы|\.ВидРасходовНУ\s*=\s*Перечисления\.ВидыРасходовНУ\.ТранспортныеРасходы\s*;/u.test(tLine),
      false,
      `BSL must NEVER assign ВидыРасходовНУ.ТранспортныеРасходы: ${tLine}`
    );
    assert.match(
      tLine,
      /ЗНАЧЕНИЕ\(Перечисление\.ВидыРасходовНУ\.ТранспортныеРасходы\)|=\s*Перечисления\.ВидыРасходовНУ\.ТранспортныеРасходы(?:\s+(?:И|Тогда)|\)\s*;)/u,
      `Every ТранспортныеРасходы reference in BSL must be a read-only predicate: ${tLine}`
    );
  }
  assert.match(bsl, /ОбСЗ\.ВидРасходовНУ = Перечисления\.ВидыРасходовНУ\.ТранспортныеРасходы Тогда/u);
  assert.match(bsl, /\[АВТОЛЕКАРЬ СЗ\]/u);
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

  // Verify April 2026 Package_1C.json synchronizes 20.01 direct costs and 90.01.1 works revenue on the same monthly nomenclatureGroup
  const aprilWorksSalesDocs = pkg.documents.filter(
    (d) =>
      d.date >= '2026-04-01' &&
      d.date <= '2026-04-30' &&
      d.metaType1C === 'РеализацияТоваровУслуг' &&
      d.header.operationKind1C === 'Услуги'
  );
  assert.ok(aprilWorksSalesDocs.length >= 1, 'Expected April 2026 works РеализацияТоваровУслуг (Услуги)');
  const aprilTargetNg = aprilWorksSalesDocs[0].rows[0]?.nomenclatureGroup || '';
  assert.equal(aprilTargetNg, 'Реконструкция кровли', 'April 2026 works revenue nomenclatureGroup must be Реконструкция кровли');
  const aprilGoodsSalesDocs = pkg.documents.filter(
    (d) =>
      d.date >= '2026-04-01' &&
      d.date <= '2026-04-30' &&
      d.metaType1C === 'РеализацияТоваровУслуг' &&
      d.header.operationKind1C === 'Товары'
  );
  for (const gDoc of aprilGoodsSalesDocs) {
    assert.equal(
      gDoc.rows[0]?.nomenclatureGroup,
      'Основная номенклатурная группа',
      'April 2026 41.01 goods resale must stay isolated on Основная номенклатурная группа'
    );
  }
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

  // =========================================================================
  // 6. v7 Full Line-by-Line Audit Verification (All 6 Mandatory Contract Gates)
  // =========================================================================
  const codeWithoutComments = bsl
    .split('\n')
    .map((line) => (line.trimStart().startsWith('//') ? '' : line.replace(/\/\/.*$/, '')))
    .join('\n');

  // 6.1 Static 1C Query Validator across ALL 1C queries in generateBslLoader.ts
  const allStringLiterals = Array.from(codeWithoutComments.matchAll(/"((?:""|[^"])*)"/gu)).map((m) => m[1]);
  const queryLiterals = allStringLiterals.filter((lit) =>
    /(?:^\s*(?:\|\s*)?(?:ВЫБРАТЬ|ИЗ\s|ГДЕ\s|ЛЕВОЕ\s+СОЕДИНЕНИЕ|ВНУТРЕННЕЕ\s+СОЕДИНЕНИЕ|СГРУППИРОВАТЬ\s+ПО|УПОРЯДОЧИТЬ\s+ПО|ОБЪЕДИНИТЬ\s+ВСЕ))|(?:ИЗ\s+(?:Справочник|Документ|Регистр|План))/iu.test(
      lit
    )
  );
  assert.ok(queryLiterals.length >= 40, `Expected >= 40 1C query fragments, got ${queryLiterals.length}`);
  assert.equal(codeWithoutComments.includes('ЗНАЧЕНИЕЗАПОЛНЕНО('), false, '1C query language does NOT have ЗНАЧЕНИЕЗАПОЛНЕНО');
  for (const qLit of queryLiterals) {
    assert.equal(
      /(?:ЗНАЧЕНИЕЗАПОЛНЕНО|СОКРЛП|НРЕГ|ВРЕГ|СТРДЛИНА|ПУСТАЯСТРОКА)\s*\(/iu.test(qLit),
      false,
      `Forbidden BSL-only function found inside 1C query literal: ${qLit}`
    );
    assert.equal(
      /(?:МАКСИМУМ|МИНИМУМ)\s*\([^)]*Субконто/iu.test(qLit),
      false,
      `Forbidden МАКСИМУМ/МИНИМУМ over composite Субконто found in 1C query: ${qLit}`
    );
    assert.equal(
      /ПлановыеНачисления\.СрезПоследних\s*\([^)]*Организация/iu.test(qLit),
      false,
      `ПлановыеНачисления in 3.0.35.27 has NO Организация dimension: ${qLit}`
    );
  }
  assert.equal(
    /\b(?:Орг|ФЛ)\.ЭтоГруппа\b/u.test(codeWithoutComments),
    false,
    'Non-hierarchical Организации and ФизическиеЛица must NEVER be queried with .ЭтоГруппа'
  );
  assert.match(
    bsl,
    /Док\.ФизическоеЛицо[\s\S]*?Док\.Сумма[\s\S]*?Док\.Процент[\s\S]*?Док\.СпособРасчета[\s\S]*?Док\.ДатаДействия[\s\S]*?Док\.ДатаОкончания[\s\S]*?ИЗ Документ\.ИсполнительныйЛист КАК Док/u
  );
  assert.equal(/Док\.(?:ДействуетС|ДействуетПо)\b/u.test(codeWithoutComments), false, 'ИсполнительныйЛист does NOT have ДействуетС/ДействуетПо');

  // 6.2 Static BSL Metadata Validator against schema_min.json (3.0.35.27)
  for (const nonExistentMeta of [
    'КлассификаторБанков',
    'СпособыСписанияРасходовБудущихПериодов',
    'ПорядокСписанияРасходовБудущихПериодов',
    'ЦенаПлановая',
    'ДатаПеревода',
  ]) {
    assert.equal(
      codeWithoutComments.includes(nonExistentMeta),
      false,
      `Non-existent 3.0.35.27 metadata identifier "${nonExistentMeta}" must NOT appear in BSL code`
    );
  }
  for (const enumMatch of codeWithoutComments.matchAll(/Перечислени(?:я|е)\.([\p{L}\p{N}_]+)\.([\p{L}\p{N}_]+)/gu)) {
    const [, enumName, enumVal] = enumMatch;
    if (enumVal === 'ПустаяСсылка' || enumVal === 'НайтиПоНаименованию' || enumVal === 'Индекс') continue;
    if (schema.enums[enumName]) {
      assert.ok(
        schema.enums[enumName].includes(enumVal),
        `BSL references Перечисления.${enumName}.${enumVal}, which does NOT exist in schema_min.json: [${schema.enums[enumName].join(', ')}]`
      );
    }
  }
  assert.match(bsl, /Справочники\.Банки/u);
  assert.match(bsl, /СпособПризнанияРасходов/u);
  assert.match(bsl, /Перечисления\.СпособыПризнанияРасходов\.ПоМесяцам/u);
  assert.match(bsl, /Перечисления\.СпособыПризнанияРасходов\.ПоКалендарнымДням/u);
  assert.match(bsl, /Функция\s+НайтиИлиСоздатьСпособОтраженияРасходовПоСчету\(/u);
  assert.match(bsl, /Справочники\.СпособыОтраженияРасходовПоАмортизации/u);
  assert.match(bsl, /Функция\s+РазбитьНаСловаДляПоискаОС\(/u);
  assert.match(bsl, /Функция\s+СтрокиИмеютОбщееСловоИлиКореньОС\(/u);
  assert.equal(hasTableCol('ОтчетПроизводстваЗаСмену', 'Продукция', 'ПлановаяСтоимость'), true);
  assert.equal(hasTableCol('ОтчетПроизводстваЗаСмену', 'Продукция', 'Счет'), true);
  assert.match(bsl, /УстановитьЕслиЕсть\(СтрПрод,\s*"ПлановаяСтоимость"/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(СтрПрод,\s*"Счет"/u);
  assert.equal(hasHeaderAttr('КадровыйПеревод', 'ДатаНачала'), true);
  assert.equal(hasHeaderAttr('КадровыйПеревод', 'ОбособленноеПодразделение'), true, 'КадровыйПеревод in 3.0.35.27 has ОбособленноеПодразделение (Справочник.Организации)');
  assert.equal(hasHeaderAttr('КадровыйПеревод', 'ИзменитьПодразделениеИДолжность'), true);
  assert.equal(hasHeaderAttr('КадровыйПеревод', 'ИзменитьНачисления'), true);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"ОбособленноеПодразделение",\s*ОргСсылка\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"ДатаНачала",\s*НачалоДня\(ДатаДок\)\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"ИзменитьПодразделениеИДолжность",\s*Истина\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"ИзменитьНачисления",\s*Истина\)/u);
  const juneDocs = pkg.documents.filter((d) => d.date >= '2026-06-01' && d.date <= '2026-06-30');
  const juneValeyevTransfer = juneDocs.find(
    (d) => d.metaType1C === 'КадровыйПеревод' && /валеев/iu.test(d.header.employeeName || '')
  );
  assert.ok(juneValeyevTransfer, 'Expected 2026-06-01 КадровыйПеревод for Валеев В.В. in June package');
  assert.equal(juneValeyevTransfer.date, '2026-06-01');
  assert.equal(hasHeaderAttr('ВозвратТоваровОтПокупателя', 'СчетУчетаНДС'), true);
  assert.equal(hasTableCol('ВозвратТоваровОтПокупателя', 'Товары', 'Себестоимость'), true);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СчетУчетаНДС",\s*НайтиСчет\("19\.03"\)\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\([\p{L}\p{N}_]+,\s*"Себестоимость"/u);

  // 6.3 UI Form Elements Check (all 4 buttons added on server form creation + Button 3 heals СтатьиЗатрат)
  const formCreateIdx = bsl.indexOf('Процедура ПриСозданииНаСервере(');
  const formCreateBody = bsl.slice(formCreateIdx, bsl.indexOf('КонецПроцедуры', formCreateIdx));
  for (const btnElementName of [
    'КнопкаВыгрузитьБазу0',
    'КнопкаЗагрузитьПакет',
    'КнопкаПроверитьЗакрытиеМесяца',
    'КнопкаОчиститьЛог',
  ]) {
    assert.match(
      formCreateBody,
      new RegExp(`Элементы\\.Добавить\\("${btnElementName}",\\s*Тип\\("КнопкаФормы"\\)`, 'u'),
      `ПриСозданииНаСервере must add form button element ${btnElementName}`
    );
  }
  const checkCloseSrvIdx = bsl.indexOf('Процедура ПроверитьОшибкиЗакрытияМесяцаНаСервере()');
  const checkCloseSrvBody = bsl.slice(checkCloseSrvIdx, bsl.indexOf('КонецПроцедуры', checkCloseSrvIdx));
  assert.match(
    checkCloseSrvBody,
    /ВылечитьСправочникСтатьиЗатратПередЗагрузкой\(ОргПров\)/u,
    'Button 3 server handler must heal СтатьиЗатрат before running pre-closing diagnostics'
  );

  // 6.4 Package_1C.json Full-Year Audit Contract (all 5 Part-2 fixes)
  assert.equal(
    pkg.organization.accountNumber,
    '40702810955230152516',
    'ООО «Завод» (ИНН 7810119529) must carry real settlement account 40702810955230152516'
  );

  // 02.07.2026 court penalty (7,000) & fine (3,000) with 91.02 -> ОперацияБух (manual_operation), while 05.11.2026 stays КорректировкаДолга
  const jul02StabilityDocs = pkg.documents.filter(
    (d) => d.date === '2026-07-02' && (Math.abs(d.header.amount - 7000) < 1 || Math.abs(d.header.amount - 3000) < 1)
  );
  assert.ok(jul02StabilityDocs.length >= 2, 'Expected 02.07.2026 court penalty (7,000) and fine (3,000) documents');
  for (const dJul02 of jul02StabilityDocs) {
    assert.equal(dJul02.metaType1C, 'ОперацияБух', '02.07.2026 penalty/fine with 91.* must route to ОперацияБух');
    assert.equal(dJul02.executionStrategy, 'manual_operation');
  }
  const nov05DebtAdj = pkg.documents.find((d) => d.date === '2026-11-05' && Math.abs(d.header.amount - 15000) < 1);
  assert.ok(nov05DebtAdj && nov05DebtAdj.metaType1C === 'КорректировкаДолга', '05.11.2026 60.01->62.01 offset must stay native КорректировкаДолга');
  assert.match(bsl, /ПрКД91[\s\S]{0,220}?"91\."[\s\S]{0,160}?ВидМета\s*=\s*"ОперацияБух"/u);

  // 17.07.2026 bank loan (4,000,000) -> ПАО «Банк Санкт-Петербург» (7831000027) + contract kind Прочее
  const jul17LoanDoc = pkg.documents.find((d) => d.date === '2026-07-17' && Math.abs(d.header.amount - 4000000) < 1);
  assert.ok(jul17LoanDoc, 'Expected 17.07.2026 4,000,000 ₽ bank loan receipt');
  assert.ok(jul17LoanDoc.header.counterpartyKey.length > 0, '17.07.2026 loan must resolve counterpartyKey');
  assert.ok(jul17LoanDoc.header.contractKey.length > 0, '17.07.2026 loan must resolve contractKey');
  const loanCp = pkg.catalogs.counterparties.find((c) => c.key === jul17LoanDoc.header.counterpartyKey);
  const loanCtr = pkg.catalogs.contracts.find((c) => c.key === jul17LoanDoc.header.contractKey);
  assert.equal(loanCp?.inn, '7831000027');
  assert.equal(loanCtr?.kind, 'Прочее');

  // 31.05.2026 promissory note interest (7,898.63) -> ПАО «Банк Санкт-Петербург» (7831000027), ZERO "Эмитент векселя" in Package_1C.json
  const may31InterestDoc = pkg.documents.find(
    (d) => d.date === '2026-05-31' && d.metaType1C === 'ОперацияБух' && Math.abs(d.header.amount - 7898.63) < 0.5
  );
  assert.ok(may31InterestDoc, 'Expected 31.05.2026 promissory note interest ОперацияБух');
  const may31Cp = pkg.catalogs.counterparties.find((c) => c.key === may31InterestDoc.header.counterpartyKey);
  assert.equal(may31Cp?.inn, '7831000027', '31.05.2026 interest must bind to ПАО «Банк Санкт-Петербург» (7831000027)');
  assert.equal(/Эмитент\s+векселя/iu.test(serializedPkg), false, 'Generic placeholder "Эмитент векселя" must NEVER appear in Package_1C.json');

  // 10.06.2026 ООО «Мебельпроф» (15,000 on 10.09 + 12,500 write-off to 26) -> ПТУ + paired ПередачаМатериаловВЭксплуатацию (ПередачаИнвентаря)
  const jun10Ptu = pkg.documents.find(
    (d) => d.date === '2026-06-10' && d.metaType1C === 'ПоступлениеТоваровУслуг' && Math.abs(d.header.amount - 15000) < 1
  );
  const jun10Expl = pkg.documents.find(
    (d) => d.date === '2026-06-10' && d.metaType1C === 'ПередачаМатериаловВЭксплуатацию' && Math.abs(d.header.amount - 12500) < 1
  );
  assert.ok(jun10Ptu, 'Expected 10.06.2026 ПоступлениеТоваровУслуг for 15,000 ₽');
  assert.equal(
    jun10Ptu.entries.some((e) => e.debit === '26' || e.debit.startsWith('МЦ')),
    false,
    '10.06.2026 ПТУ entries must not retain inline 26 or МЦ.04 write-off lines'
  );
  assert.ok(jun10Expl, 'Expected paired 10.06.2026 ПередачаМатериаловВЭксплуатацию for 12,500 ₽');
  assert.equal(jun10Expl.header.operationKind1C, 'ПередачаИнвентаря');
  assert.equal(jun10Expl.rows[0]?.account, '10.09');
  assert.equal(jun10Expl.rows[0]?.costAccount, '26');
  assert.match(bsl, /ИнвентарьИХозяйственныеПринадлежности/u);

  // 6.5 PKO ПолучениеНаличныхВБанке Dual-Field Contract (Контрагент + СубконтоКт1)
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"Контрагент",\s*БанкСчетПКО\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СубконтоКт1",\s*БанкСчетПКО\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ПКО,\s*"Контрагент",\s*ОсновнойБанковскийСчет\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ПКО,\s*"СубконтоКт1",\s*ОсновнойБанковскийСчет\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"Контрагент",\s*БанкСчФинПКО\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СубконтоКт1",\s*БанкСчФинПКО\)/u);
  assert.match(
    bsl,
    /Если\s+НЕ\s+ЗначениеЗаполнено\(ОбПКОПров\.Контрагент\)\s+Или\s+НЕ\s+ЗначениеЗаполнено\(ОбПКОПров\.СубконтоКт1\)\s+Тогда/u
  );

  // 6.6 СписаниеСРасчетногоСчета (ПеречислениеПодотчетномуЛицу -> ФизЛицо), ПТУ 76.09 + Auto-Payment, and НачислениеЗарплаты (26% ПФР + Вычеты + ЗакрытиеМесяца trigger)
  const ssrsStartIdx = codeWithoutComments.indexOf('ИначеЕсли ВидМета = "СписаниеСРасчетногоСчета" Тогда');
  const ssrsEndIdx = codeWithoutComments.indexOf('ИначеЕсли ВидМета = "ПриходныйКассовыйОрдер"', ssrsStartIdx);
  const ssrsBlock = codeWithoutComments.slice(ssrsStartIdx, ssrsEndIdx);
  assert.ok(ssrsBlock.length > 500, 'Expected СписаниеСРасчетногоСчета handler block');
  assert.match(ssrsBlock, /УстановитьЕслиЕсть\(ДокОбъект,\s*"ФизЛицо",\s*СотрСтруктура\.ФизЛицо\)/u);
  assert.equal(
    /УстановитьЕслиЕсть\(ДокОбъект,\s*"Контрагент",\s*СотрСтруктура\.ФизЛицо\)/u.test(ssrsBlock),
    false,
    'СписаниеСРасчетногоСчета (ПеречислениеПодотчетномуЛицу) must set ФизЛицо, NEVER Контрагент = СотрСтруктура.ФизЛицо'
  );
  assert.match(bsl, /ЭтоПТУ7609\s*=\s*\(СокрЛП\(КодКтШапки\)\s*=\s*"76\.09"/u);
  assert.match(bsl, /СоздатьСвязанноеСписаниеПриНемедленнойОплате\(/u);
  const pfrFnIdx = bsl.indexOf('Функция ПолучитьСтавкуПФРБазы(');
  const pfrFnBody = bsl.slice(pfrFnIdx, bsl.indexOf('КонецФункции', pfrFnIdx));
  assert.match(pfrFnBody, /СтавкаПФР\s*=\s*26;/u, 'ПолучитьСтавкуПФРБазы must default to 26% for educational 1C:BP 3.0.35.27');
  assert.match(bsl, /Функция\s+НайтиВидВычетаНДФЛПоКодуФНС\(/u);
  assert.match(bsl, /ДокОбъект\.ПримененныеВычетыНаДетейИИмущественные\.Добавить\(\)/u);
  assert.match(
    bsl,
    /Если\s+ВидОпРегл\s*=\s*"ЗакрытиеМесяца"[^\n]*Тогда[\s\S]{0,220}?ОбеспечитьНачислениеЗарплатыЗаМесяц\(/u
  );

  // =========================================================================
  // 7. v8 Reference Q1 Closing & Live 20.01 WIP Contract (All 3 Targeted Fixes)
  // =========================================================================

  // 7.1 НайтиИлиСоздатьНоменклатурнуюГруппу: "Реконструкция кровли" checks active "кровл" group (e.g. Base 0 "Кровля и Труба") BEFORE НайтиПоНаименованию
  const ngFnIdx = bsl.indexOf('Функция НайтиИлиСоздатьНоменклатурнуюГруппу(');
  const ngFnBody = bsl.slice(ngFnIdx, bsl.indexOf('КонецФункции', ngFnIdx));
  const krovlCheckIdx = ngFnBody.indexOf('Если НРегИскНГ = "реконструкция кровли" Тогда');
  const exactFindIdx = ngFnBody.indexOf('Справочники.НоменклатурныеГруппы.НайтиПоНаименованию(ЧистГруппа)');
  assert.ok(
    krovlCheckIdx > 0 && exactFindIdx > krovlCheckIdx,
    'НайтиИлиСоздатьНоменклатурнуюГруппу must check existing "кровл" items BEFORE НайтиПоНаименованию("Реконструкция кровли")'
  );
  assert.match(ngFnBody, /Найти\(НРегСтрКровл,\s*"кровл"\)\s*>\s*0/u);
  assert.match(ngFnBody, /Если\s+НРегСтрКровл\s*<>\s*"реконструкция кровли"\s+Тогда[\s\S]*?Возврат\s+СтрКровл\.Ссылка/u);

  // 7.2 ПодобратьНоменклатурнуюГруппуИОстатокНЗП: ALWAYS queries Хозрасчетный.Остатки(КонецДня(ДатаДок) + 1) and ALWAYS overrides СуммаНЗП when ЖивойОст20 > 0.01
  const wipFnIdx = bsl.indexOf('Функция ПодобратьНоменклатурнуюГруппуИОстатокНЗП(');
  const wipFnBody = bsl.slice(wipFnIdx, bsl.indexOf('КонецФункции', wipFnIdx));
  assert.match(wipFnBody, /КонецДняПлюс1\s*=\s*КонецДня\(ДатаДок\)\s*\+\s*1;/u);
  assert.match(
    wipFnBody,
    /ИЗ РегистрБухгалтерии\.Хозрасчетный\.Остатки\(&КонецДняПлюс1,\s*Счет\s*=\s*&Счет2001,\s*,\s*Организация\s*=\s*&Организация\)/u
  );
  assert.equal(
    wipFnBody.includes('РезНЗП.СуммаНЗП <= 0 И ЖивойОст20 > 0'),
    false,
    'Must NOT restrict ЖивойОст20 override to СуммаНЗП <= 0; must always override when ЖивойОст20 > 0.01'
  );
  assert.match(
    wipFnBody,
    /Если\s+ЖивойОст20\s*>\s*0\.01\s+Тогда[\s\S]*?РезНЗП\.СуммаНЗП\s*=\s*ЖивойОст20;[\s\S]*?\[НЗП ПО ОСТАТКУ 1С\]/u
  );
  assert.match(bsl, /УстановитьЕслиЕсть\(НовСтрНЗП,\s*"Сумма",\s*ИнфоНЗП\.СуммаНЗП\)/u);
  assert.match(bsl, /УстановитьЕслиЕсть\(НовСтрНЗП,\s*"СуммаНУ",\s*ИнфоНЗП\.СуммаНЗП\)/u);

  // 7.3 ПроверитьГотовностьКЗакрытиюМесяца: ZERO false-positive "пустое ПодразделениеДт" warnings while keeping СубконтоДт1/2, ВидРасходовНУ, ТранспортныеРасходы, 91.* НУ, and 20.01 closing base checks
  const auditFnIdx = bsl.indexOf('Функция ПроверитьГотовностьКЗакрытиюМесяца(');
  const auditFnBody = bsl.slice(auditFnIdx, bsl.indexOf('КонецФункции', auditFnIdx));
  assert.equal(
    auditFnBody.includes('ПодразделениеДт'),
    false,
    'ПроверитьГотовностьКЗакрытиюМесяца must NOT treat empty ПодразделениеДт as a defect'
  );
  assert.equal(bsl.includes('пустое ПодразделениеДт'), false);
  assert.match(auditFnBody, /пустое СубконтоДт1 на счете/u);
  assert.match(auditFnBody, /пустая СтатьяЗатрат \(СубконтоДт2\)/u);
  assert.match(auditFnBody, /не заполнен ВидРасходовНУ!/u);
  assert.match(auditFnBody, /ОШИБКА: транспортные расходы на производственном счете/u);
  assert.match(auditFnBody, /нулевая СуммаНУДт\/ПР\/ВР на счете 91\.02/u);
  assert.match(auditFnBody, /\[ЗАТРАТЫ 20\.01\]/u);

  // =========================================================================
  // 8. v9 Live April Audit Fixes: ZERO Число(Карта.Получить(...)) & Explicit СчетВедетНалоговыйУчет
  // =========================================================================
  // 8.1 Strict static ban on Число(<Идентификатор>.Получить( anywhere in generated .bsl
  const unsafeNumberMapGetMatches = Array.from(
    codeWithoutComments.matchAll(/Число\s*\(\s*[\p{L}\p{N}_]+\.Получить\s*\(/gu)
  );
  assert.equal(
    unsafeNumberMapGetMatches.length,
    0,
    `Forbidden Число(<Карта>.Получить(...)) found in BSL (throws on Неопределено in 1C 8.3): ${unsafeNumberMapGetMatches.map((m) => m[0]).join(', ')}`
  );
  assert.match(bsl, /Число\(ПолучитьИзСоответствия\(КартаКт6202,/u);
  assert.match(bsl, /Число\(ПолучитьИзСоответствия\(КартаИтог76АВ,/u);
  assert.match(bsl, /Число\(ПолучитьИзСоответствия\(КартаОстатокКВычету76,/u);
  assert.match(bsl, /Число\(ПолучитьИзСоответствия\(КартаДоходаСНачГода,/u);
  assert.match(bsl, /Число\(ПолучитьИзСоответствия\(КартаИспИмущФЛ,/u);

  // 8.2 СчетВедетНалоговыйУчет & СчетПоддерживаетНалоговыйУчетБП30 & ДобавитьОдноДвижениеОперацииБух
  const taxAccFnIdx = bsl.indexOf('Функция СчетВедетНалоговыйУчет(');
  assert.ok(taxAccFnIdx >= 0, 'BSL must define Функция СчетВедетНалоговыйУчет(КодСчетаСтр)');
  const taxAccFnBody = bsl.slice(taxAccFnIdx, bsl.indexOf('КонецФункции', taxAccFnIdx));
  for (const taxPrefix of [
    '01', '02', '04', '05', '08', '10', '20', '23', '25', '26',
    '41', '43', '44', '58', '60', '62', '76', '90', '91', '94', '97',
  ]) {
    assert.match(taxAccFnBody, new RegExp(`Преф2\\s*=\\s*"${taxPrefix}"`, 'u'));
  }
  for (const nonTaxPrefix of ['19', '50', '51', '52', '68', '69', '70', '75', '80', '99']) {
    assert.match(taxAccFnBody, new RegExp(`Преф2\\s*=\\s*"${nonTaxPrefix}"`, 'u'));
  }
  for (const nonTaxExact of ['99.02.3', '99.09', '76.02', '76.41', '76.АВ', '76.ВА']) {
    assert.ok(taxAccFnBody.includes(`"${nonTaxExact}"`), `СчетВедетНалоговыйУчет must explicitly block ${nonTaxExact}`);
  }

  assert.match(bsl, /Функция СчетПоддерживаетНалоговыйУчетБП30\(СчетСсылка,/u);
  const addMovFnIdx = bsl.indexOf('Процедура ДобавитьОдноДвижениеОперацииБух(');
  const addMovFnBody = bsl.slice(addMovFnIdx, bsl.indexOf('КонецПроцедуры', addMovFnIdx));
  assert.match(addMovFnBody, /Метаданные\.РегистрыБухгалтерии\.Хозрасчетный\.Ресурсы\.СуммаНУ\.ПризнакУчета\.Имя/u);
  assert.match(addMovFnBody, /Метаданные\.РегистрыБухгалтерии\.Хозрасчетный\.Ресурсы\.СуммаПР\.ПризнакУчета\.Имя/u);
  assert.match(addMovFnBody, /Движ\.СчетДт\[ИмяПризнакаНУ\]/u, 'Must check Движ.СчетДт[ИмяПризнакаНУ] before filling *Дт NU');
  assert.match(addMovFnBody, /Движ\.СчетКт\[ИмяПризнакаНУ\]/u, 'Must check Движ.СчетКт[ИмяПризнакаНУ] before filling *Кт NU');
  assert.match(addMovFnBody, /Движ\.СчетДт\[ИмяПризнакаПР\]/u, 'Must check Движ.СчетДт[ИмяПризнакаПР] before filling *Дт PR');
  assert.match(addMovFnBody, /Движ\.СчетКт\[ИмяПризнакаПР\]/u, 'Must check Движ.СчетКт[ИмяПризнакаПР] before filling *Кт PR');
  assert.match(addMovFnBody, /СчетПоддерживаетНалоговыйУчетБП30\(Движ\.СчетДт,\s*КодДтСтр\)/u);
  assert.match(addMovFnBody, /СчетПоддерживаетНалоговыйУчетБП30\(Движ\.СчетКт,\s*КодКтСтр\)/u);
  assert.equal(addMovFnBody.includes('СуммаПРКт = СуммаДвиж'), false, 'Never populate СуммаПРКт on credit side');
  assert.match(addMovFnBody, /Лев\(КодДтСтр,\s*2\)\s*<>\s*"99"/u, 'Never populate СуммаПР on 99.* accounts');
  assert.match(addMovFnBody, /\[ОПЕРАЦИЯ БУХ НУ\] Ошибка заполнения СуммаНУ\/ПР/u);
  assert.match(bsl, /Процедура ВылечитьНулевыеСуммыНУВОперацияхБухПериода\(/u);

  // =========================================================================
  // 9. v10 Bank/Cash Non-Empty РасшифровкаПлатежа + Live 76.09 Kopeck Sync + [ОШИБКА 0 ПРОВОДОК] Guard
  // =========================================================================
  // 9.1 УстановитьКоррСчетБанкаКассыПоМетаданным populates СтрКоррК fields (СчетРасчетов, СчетУчетаРасчетовСКонтрагентом, СчетКредита/СчетДебета, СуммаПлатежа, СуммаВзаиморасчетов, СтатьяДвиженияДенежныхСредств)
  const setCorrFnIdx = bsl.indexOf('Процедура УстановитьКоррСчетБанкаКассыПоМетаданным(');
  const setCorrFnBody = bsl.slice(setCorrFnIdx, bsl.indexOf('КонецПроцедуры', setCorrFnIdx));
  assert.match(setCorrFnBody, /СтрКоррК\s*=\s*ДокОбъект\.РасшифровкаПлатежа\.Добавить\(\);/u);
  assert.match(setCorrFnBody, /УстановитьЕслиЕсть\(СтрКоррК,\s*"СчетРасчетов",\s*СчетКоррСсылка\)/u);
  assert.match(setCorrFnBody, /УстановитьЕслиЕсть\(СтрКоррК,\s*"СчетУчетаРасчетовСКонтрагентом",\s*СчетКоррСсылка\)/u);
  assert.match(setCorrFnBody, /УстановитьЕслиЕсть\(СтрКоррК,\s*"СчетКредита",\s*СчетКоррСсылка\)/u);
  assert.match(setCorrFnBody, /УстановитьЕслиЕсть\(СтрКоррК,\s*"СчетДебета",\s*СчетКоррСсылка\)/u);
  assert.match(setCorrFnBody, /УстановитьЕслиЕсть\(СтрКоррК,\s*"СуммаПлатежа",\s*СуммаОперации\)/u);
  assert.match(setCorrFnBody, /УстановитьЕслиЕсть\(СтрКоррК,\s*"СуммаВзаиморасчетов",\s*СуммаОперации\)/u);
  assert.match(setCorrFnBody, /УстановитьЕслиЕсть\(СтрКоррК,\s*"СтатьяДвиженияДенежныхСредств",\s*СтатьяДДССсылка\)/u);

  // 9.2 ПоступлениеНаРасчетныйСчет (ПрочееПоступление) & СписаниеСРасчетногоСчета (ПрочееСписание) pass ЗаполнятьСтрокуТЧКассы = Истина and never clear РасшифровкаПлатежа afterward
  const pnrsIdx = bsl.indexOf('ИначеЕсли ВидМета = "ПоступлениеНаРасчетныйСчет" Тогда');
  const ssrsIdx = bsl.indexOf('ИначеЕсли ВидМета = "СписаниеСРасчетногоСчета" Тогда', pnrsIdx);
  const cashBranchIdx = bsl.indexOf('ИначеЕсли ВидМета = "ПриходныйКассовыйОрдер"', ssrsIdx);
  const pnrsBody = bsl.slice(pnrsIdx, ssrsIdx);
  const ssrsBody = bsl.slice(ssrsIdx, cashBranchIdx);

  const pnrsCallIdx = pnrsBody.indexOf(
    'УстановитьКоррСчетБанкаКассыПоМетаданным(ДокОбъект, СчПрочП, Истина, Истина, СуммаШапки, СтатьяДДСП, ПодразделениеОрг)'
  );
  assert.ok(pnrsCallIdx > 0, 'ПрочееПоступление must call УстановитьКоррСчетБанкаКассыПоМетаданным with 4th arg = Истина');
  assert.equal(
    pnrsBody.indexOf('РасшифровкаПлатежа.Очистить()', pnrsCallIdx),
    -1,
    'ПрочееПоступление must NEVER clear РасшифровкаПлатежа after УстановитьКоррСчетБанкаКассыПоМетаданным'
  );
  assert.match(pnrsBody, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СубконтоКт1",\s*КонтрСсылка\)/u);
  assert.match(pnrsBody, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СубконтоКт2",\s*ДогСсылка\)/u);
  assert.match(pnrsBody, /УстановитьЕслиЕсть\(ДокОбъект,\s*"СубконтоКт3",\s*Неопределено\)/u);
  assert.match(pnrsBody, /СтрВексП\s*=\s*ДокОбъект\.РасшифровкаПлатежа\[0\];/u);
  assert.match(pnrsBody, /УстановитьЕслиЕсть\(СтрВексП,\s*"СубконтоКт1",\s*КонтрСсылка\)/u);
  assert.match(pnrsBody, /УстановитьЕслиЕсть\(СтрВексП,\s*"СубконтоКт2",\s*ДогСсылка\)/u);
  assert.match(pnrsBody, /УстановитьЕслиЕсть\(СтрВексП,\s*"СубконтоКт3",\s*Неопределено\)/u);
  assert.match(
    pnrsBody,
    /ИЗ РегистрБухгалтерии\.Хозрасчетный\.Остатки\(&ГраницаОст,\s*Счет\s*=\s*&Счет7609,\s*,\s*Организация\s*=\s*&Организация\s+И\s+Субконто1\s*=\s*&Контрагент\)/u
  );
  assert.match(pnrsBody, /Если\s+ЖивОст76Векс\s*>\s*0\.01\s+И\s+РазнОст76\s*<\s*5\s+Тогда[\s\S]*?СуммаШапки\s*=\s*ЖивОст76Векс;/u);

  const ssrsCallIdx = ssrsBody.indexOf(
    'УстановитьКоррСчетБанкаКассыПоМетаданным(ДокОбъект, СчПрочС, Ложь, Истина, СуммаШапки, СтатьяДДСС, ПодразделениеОрг)'
  );
  assert.ok(ssrsCallIdx > 0, 'ПрочееСписание must call УстановитьКоррСчетБанкаКассыПоМетаданным with 4th arg = Истина');
  assert.equal(
    ssrsBody.indexOf('РасшифровкаПлатежа.Очистить()', ssrsCallIdx),
    -1,
    'ПрочееСписание must NEVER clear РасшифровкаПлатежа after УстановитьКоррСчетБанкаКассыПоМетаданным'
  );

  // 9.3 Post-conduct zero-movement guard [ОШИБКА 0 ПРОВОДОК] in СоздатьНативныйДокумент1С
  const createNativeIdx = bsl.indexOf('Функция СоздатьНативныйДокумент1С(');
  const createNativeBody = bsl.slice(createNativeIdx, bsl.indexOf('КонецФункции', createNativeIdx));
  assert.match(
    createNativeBody,
    /ДокОбъект\.Записать\(РежимЗаписиДокумента\.Проведение\);[\s\S]*?ВЫБРАТЬ ПЕРВЫЕ 1 Сумма ИЗ РегистрБухгалтерии\.Хозрасчетный ГДЕ Регистратор = &Ссылка[\s\S]*?\[ОШИБКА 0 ПРОВОДОК\]/u
  );

  // 9.4 v15 Package_1C.json Contract: Zero self-named contracts, traceable [Q# Оп.##] comments, SRO 30.06 76.09 contract 44, Promissory note contracts, and 09.09 notice 747
  const cpByKey = new Map(pkg.catalogs.counterparties.map((cp) => [cp.key, cp]));
  for (const c of pkg.catalogs.contracts) {
    const owner = cpByKey.get(c.counterpartyKey);
    if (owner) {
      const normContract = c.name.replace(/[«»"'`.,\s]|ООО|АО|ПАО|ЗАО|ИП/giu, '').toLowerCase();
      const normOwner = owner.name.replace(/[«»"'`.,\s]|ООО|АО|ПАО|ЗАО|ИП/giu, '').toLowerCase();
      assert.notEqual(
        normContract,
        normOwner,
        `Contract must never be self-named after counterparty: "${c.name}" for "${owner.name}"`
      );
    }
  }
  assert.ok(
    pkg.documents.some((d) => /^\[Q\d+\s+Оп\.\d+\]/u.test(d.comment)),
    'Package_1C.json documents must carry traceable [Q# Оп.##] comments'
  );
  const sroJuneDoc = pkg.documents.find(
    (d) => d.date === '2026-06-30' && d.header.amount > 0 && /союз\s*строителей|сро/iu.test(d.comment) && d.metaType1C === 'ПоступлениеТоваровУслуг'
  );
  assert.ok(sroJuneDoc, 'Expected 30.06.2026 SRO Союз строителей ПоступлениеТоваровУслуг document');
  assert.equal(sroJuneDoc.header.creditAccount, '76.09', '30.06 SRO must use 76.09 settlement account, not 60.01');
  const sroContract = pkg.catalogs.contracts.find((c) => c.key === sroJuneDoc.header.contractKey);
  assert.equal(sroContract?.name, '44 от 23.03.2026', '30.06 SRO must bind strictly to Base 0 contract "44 от 23.03.2026"');

  for (const vDate of ['2026-04-30', '2026-05-31', '2026-07-03']) {
    const vDoc = pkg.documents.find(
      (d) => d.date === vDate && d.metaType1C === 'ОперацияБух' && d.entries.some((e) => e.debit === '76.09' && e.credit === '91.01')
    );
    assert.ok(vDoc, `Expected promissory note interest ОперацияБух on ${vDate}`);
    const vCtr = pkg.catalogs.contracts.find((c) => c.key === vDoc.header.contractKey);
    assert.equal(vCtr?.name, 'Вексель 15% от 17.03.2026', `${vDate} note interest must bind to "Вексель 15% от 17.03.2026"`);
  }
  for (const vDateQ3 of ['2026-08-31', '2026-09-03', '2026-09-09']) {
    const vDocQ3 = pkg.documents.find(
      (d) => d.date === vDateQ3 && d.metaType1C === 'ОперацияБух' && d.entries.some((e) => e.debit === '76.09' && e.credit === '91.01')
    );
    assert.ok(vDocQ3, `Expected August promissory note interest ОперацияБух on ${vDateQ3}`);
    const vCtrQ3 = pkg.catalogs.contracts.find((c) => c.key === vDocQ3.header.contractKey);
    assert.equal(vCtrQ3?.name, 'Договор по векселям от 13.08.2026', `${vDateQ3} note interest must bind to "Договор по векселям от 13.08.2026"`);
  }

  assert.ok(Object.keys(pkg.monthlyPayrollReflection ?? {}).length >= 6, 'Expected monthlyPayrollReflection schedule in Package_1C.json');
  assert.ok(
    pkg.propertyTaxDeductionNotices?.some(
      (n) => n.noticeNumber === '747' && n.taxAuthorityCode === '7816' && n.deductionCode === '311' && n.propertyAmount === 2000000
    ),
    'Expected property tax deduction notice № 747 (ИФНС 7816, code 311, 2,000,000 ₽)'
  );

  // 9.5 v15.1 Package_1C.json April Hotfix Invariants: 2026-04-04 ОперацияБух (99.02.3/76.02 = 5,000 ₽) & 2026-04-30 Bank SPB 76.09 = 11,210.84 ₽ sorted AFTER ОперацияБух
  const apr04OpDoc = pkg.documents.find(
    (d) => d.date === '2026-04-04' && d.metaType1C === 'ОперацияБух'
  );
  assert.ok(apr04OpDoc, '2026-04-04 ОперацияБух (203,710 ₽) must exist in Package_1C.json');
  assert.ok(
    apr04OpDoc.entries.some((e) => e.debit === '99.02.3' && e.credit === '76.02' && e.amount === 5000),
    '2026-04-04 ОперацияБух must contain Дт 99.02.3 Кт 76.02 = 5,000 ₽'
  );
  const apr30AccrualIdx = pkg.documents.findIndex(
    (d) =>
      d.date === '2026-04-30' &&
      d.metaType1C === 'ОперацияБух' &&
      d.entries.some((e) => e.debit === '76.09' && e.credit === '91.01' && Math.abs(e.amount - 7643.84) < 0.01)
  );
  const apr30BankInIdx = pkg.documents.findIndex(
    (d) =>
      d.date === '2026-04-30' &&
      d.metaType1C === 'ПоступлениеНаРасчетныйСчет' &&
      d.header.creditAccount === '76.09'
  );
  assert.ok(apr30AccrualIdx >= 0, '30.04.2026 ОперацияБух (76.09 -> 91.01, 7,643.84 ₽) must exist');
  assert.ok(apr30BankInIdx > apr30AccrualIdx, '30.04.2026 ПоступлениеНаРасчетныйСчет (76.09) must sort AFTER ОперацияБух interest accrual');
  assert.equal(pkg.documents[apr30BankInIdx].header.amount, 11210.84, '30.04.2026 76.09 receipt must be 11,210.84 ₽ (zero 0.12 tail)');
});

test('10. v11 Full-year (06.2026–12.2026) safeguards: 68.04.1 budget levels, 76.41 alimony split, MOL & payroll reflection, OS 01.01 lookup, and БезУчетаВыручки audit', () => {
  const bsl = generateBslLoader();

  // 10.1 68.04.1 split by Субконто2 (УровниБюджетов) + zero-posting check in СоздатьУплатуНалоговПоЖивымОстаткам1С
  const taxFnIdx = bsl.indexOf('Функция СоздатьУплатуНалоговПоЖивымОстаткам1С(');
  assert.ok(taxFnIdx > 0, 'СоздатьУплатуНалоговПоЖивымОстаткам1С must exist');
  const taxFnBody = bsl.slice(taxFnIdx, bsl.indexOf('КонецФункции', taxFnIdx));
  assert.match(taxFnBody, /Ост\.Субконто2\s+КАК\s+УровеньБюджета/u);
  assert.match(taxFnBody, /УстановитьЕслиЕсть\(ДокНал,\s*"СубконтоДт2",\s*УрБюджЗап\)/u);
  assert.match(taxFnBody, /\[ОШИБКА 0 ПРОВОДОК\][\s\S]*?СписаниеСРасчетногоСчета \(уплата налога/u);

  // 10.2 76.41 Alimony split after monthly payroll
  assert.match(bsl, /Функция СоздатьСписанияАлиментовПоСальдо7641\(/u);
  assert.match(bsl, /Функция ДокументЭтоПеречислениеАлиментов7641\(/u);
  assert.match(
    bsl,
    /ИначеЕсли\s+ЭтоПеречислениеАлиментов7641\s+Тогда[\s\S]*?ОбеспечитьНачислениеЗарплатыЗаМесяц[\s\S]*?СоздатьСписанияАлиментовПоСальдо7641/u
  );

  // 10.3 Bank ПеречислениеНалога & ПеречислениеПодотчетномуЛицу keep non-empty РасшифровкаПлатежа
  const createNativeIdx = bsl.indexOf('Функция СоздатьНативныйДокумент1С(');
  const createNativeBody = bsl.slice(createNativeIdx, bsl.indexOf('КонецФункции', createNativeIdx));
  assert.match(
    createNativeBody,
    /УстановитьКоррСчетБанкаКассыПоМетаданным\(ДокОбъект,\s*СчетНалогаОдиноч,\s*Ложь,\s*Истина,/u
  );
  assert.match(
    createNativeBody,
    /УстановитьКоррСчетБанкаКассыПоМетаданным\(ДокОбъект,\s*СчПодотчБ,\s*Ложь,\s*Истина,/u
  );

  // 10.4 ПередачаМатериаловВЭксплуатацию, ПринятиеКУчетуОС, ПередачаОС, СписаниеОС, Увольнение, АвансовыйОтчет
  assert.match(createNativeBody, /ПолучитьФизЛицоМОЛДляПередачиВЭксплуатацию\(ОргСсылка,\s*СотрСтр,\s*ТекстОперации\)/u);
  assert.match(createNativeBody, /ПодобратьОСИзЖивыхОстатков0101\(ОргСсылка,\s*ДатаДок,\s*ОССсылка/u);
  assert.match(createNativeBody, /НайтиИлиСоздатьПричинуСписанияОС\(\)/u);
  assert.match(createNativeBody, /НайтиИлиСоздатьОснованиеУвольненияТКРФ\(\)/u);
  assert.match(createNativeBody, /УстановитьЕслиЕсть\(СтрТов,\s*"ВидДокВходящий"/u);
  assert.match(createNativeBody, /УстановитьЕслиЕсть\(СтрПроч,\s*"ВидДокВходящий"/u);

  // 10.5 Employee payroll cost reflection (26 vs 20.01 + monthly NG) & extended [ОШИБКА 0 ПРОВОДОК]
  assert.match(bsl, /Функция НайтиИлиСоздатьСпособОтраженияЗарплатыВБухУчете\(/u);
  assert.match(bsl, /Процедура ОбновитьСпособыУчетаЗарплатыСотрудниковНаНачалоМесяца\(/u);
  assert.match(
    createNativeBody,
    /Если\s+СуммаШапки\s*>\s*0\s+И\s+ВидМета\s*<>\s*"СчетНаОплатуПокупателю"\s+И\s+ВидМета\s*<>\s*"ПриемНаРаботу"/u
  );

  // 10.6 Pre-closing audit checks УчетнаяПолитикаОрганизаций (Без учета выручки) before flagging [ЗАТРАТЫ 20.01]
  const auditIdx = bsl.indexOf('Функция ПроверитьГотовностьКЗакрытиюМесяца(');
  const auditBody = bsl.slice(auditIdx, bsl.indexOf('КонецФункции', auditIdx));
  assert.match(auditBody, /РегистрСведений\.УчетнаяПолитикаОрганизаций\.СрезПоследних/u);
  assert.match(auditBody, /ПорядокСписанияРасходовНаСебестоимостьУслуг/u);
  assert.match(auditBody, /РазрешеноБезВыручкиУП/u);

  // 10.7 v12 Regression Gate: June Валеев В.В. КадровыйПеревод ОбособленноеПодразделение + Read-Only Existing Employees + [АВТОЛЕКАРЬ СОТРУДНИКИ]
  assert.match(
    createNativeBody,
    /УстановитьЕслиЕсть\(ДокОбъект,\s*"ОбособленноеПодразделение",\s*ОргСсылка\);/u,
    'КадровыйПеревод MUST populate ОбособленноеПодразделение = ОргСсылка so Валеев В.В. never loses ООО "Завод" in HR registers'
  );

  const findOrCreateEmpIdx = bsl.indexOf('Функция НайтиИлиСоздатьФизЛицоИСотрудника(ОрганизацияСсылка,');
  assert.ok(findOrCreateEmpIdx > 0, 'НайтиИлиСоздатьФизЛицоИСотрудника(ОрганизацияСсылка, ...) must exist');
  const findOrCreateEmpBody = bsl.slice(findOrCreateEmpIdx, bsl.indexOf('КонецФункции', findOrCreateEmpIdx));
  assert.equal(
    findOrCreateEmpBody.includes('.ПолучитьОбъект('),
    false,
    'НайтиИлиСоздатьФизЛицоИСотрудника must NEVER call .ПолучитьОбъект() on existing employees or physical persons (strictly read-only return)'
  );
  assert.match(
    findOrCreateEmpBody,
    /Если\s+ЗначениеЗаполнено\(СотрудникСсылка\)\s+Тогда[\s\S]{0,420}?Возврат\s+Результат;\s*\n\s*КонецЕсли;/u,
    'Existing employee found in Справочники.Сотрудники must be returned strictly read-only without rewriting'
  );
  assert.match(
    findOrCreateEmpBody,
    /Если\s+СозданоНовоеФЛ\s+Тогда\s*\n\s*ЗаполнитьРеквизитыФизЛицаПоМетаданным\(/u,
    'ЗаполнитьРеквизитыФизЛицаПоМетаданным must run ONLY for newly created ФизическиеЛица, never mutating existing ones'
  );
  assert.match(
    findOrCreateEmpBody,
    /НовыйСотр\.ГоловнаяОрганизация\s*=\s*ОрганизацияСсылка;[\s\S]{0,120}?УстановитьЕслиЕсть\(НовыйСотр,\s*"Организация",\s*ОрганизацияСсылка\);/u
  );

  const updPayRefIdx = bsl.indexOf('Процедура ОбновитьСпособыУчетаЗарплатыСотрудниковНаНачалоМесяца(');
  const updPayRefBody = bsl.slice(updPayRefIdx, bsl.indexOf('КонецПроцедуры', updPayRefIdx));
  assert.equal(
    updPayRefBody.includes('.ПолучитьОбъект('),
    false,
    'ОбновитьСпособыУчетаЗарплатыСотрудниковНаНачалоМесяца must NEVER touch Справочники.Сотрудники (.ПолучитьОбъект() forbidden)'
  );
  assert.equal(
    updPayRefBody.includes('Для Каждого МДРС Из Метаданные.РегистрыСведений'),
    false,
    'ОбновитьСпособыУчетаЗарплатыСотрудниковНаНачалоМесяца must NOT scan arbitrary information registers heuristically'
  );
  assert.match(updPayRefBody, /БелыйСписокРегЗП\.Добавить\("БухучетЗарплатыСотрудников"\);/u);
  assert.match(updPayRefBody, /Если\s+МДРС\.Ресурсы\.Количество\(\)\s*<>\s*1\s+Тогда\s+Продолжить;\s+КонецЕсли;/u);
  assert.match(
    updPayRefBody,
    /МЗпУч\.Прочитать\(\);[\s\S]*?МЗпУч\.Записать\(Истина\);/u,
    'Payroll cost-reflection register manager must call Прочитать() before Записать(Истина)'
  );

  const healEmpIdx = bsl.indexOf('Функция ВылечитьСправочникСотрудникиПередЗагрузкой(');
  assert.ok(healEmpIdx > 0, 'ВылечитьСправочникСотрудникиПередЗагрузкой must exist');
  const healEmpBody = bsl.slice(healEmpIdx, bsl.indexOf('КонецФункции', healEmpIdx));
  assert.match(
    healEmpBody,
    /ИЗ Справочник\.Сотрудники КАК Сотр УПОРЯДОЧИТЬ ПО Сотр\.Код/u,
    'Employee healer must traverse ALL elements of Справочники.Сотрудники WITHOUT any ГДЕ filter by organization'
  );
  assert.match(healEmpBody, /МДСотрЛек\.Реквизиты\.Найти\("ГоловнаяОрганизация"\)/u);
  assert.match(healEmpBody, /МДСотрЛек\.Реквизиты\.Найти\("Организация"\)/u);
  assert.match(healEmpBody, /СотрОбъект\.ГоловнаяОрганизация\s*=\s*Организация;/u);
  assert.match(healEmpBody, /СотрОбъект\["Организация"\]\s*=\s*Организация;/u);
  assert.match(healEmpBody, /ИЗ Документ\.КадровыйПеревод КАК КП/u, 'Employee healer must also heal broken КадровыйПеревод (ОбособленноеПодразделение)');
  assert.match(healEmpBody, /УстановитьЕслиЕсть\(ОбКПЛек,\s*"ОбособленноеПодразделение",\s*ЦелОргКП\);/u);
  assert.match(healEmpBody, /ИЗ РегистрСведений\.ТекущиеКадровыеДанныеСотрудников КАК ТК/u);
  assert.match(healEmpBody, /\[АВТОЛЕКАРЬ СОТРУДНИКИ ОШИБКА\]/u, 'Employee healer must explicitly log [АВТОЛЕКАРЬ СОТРУДНИКИ ОШИБКА] on write failures');
  assert.match(healEmpBody, /\[АВТОЛЕКАРЬ СОТРУДНИКИ\] Проверено:/u);

  const checkCloseIdx = bsl.indexOf('Процедура ПроверитьОшибкиЗакрытияМесяцаНаСервере()');
  const checkCloseBody = bsl.slice(checkCloseIdx, bsl.indexOf('КонецПроцедуры', checkCloseIdx));
  assert.match(
    checkCloseBody,
    /ВылечитьСправочникСотрудникиПередЗагрузкой\(ОргПров\);/u,
    'Diagnostics button (Автолекарь) must invoke ВылечитьСправочникСотрудникиПередЗагрузкой'
  );
  const loadPkgIdx = bsl.indexOf('Процедура ЗагрузитьПакетНаСервере(');
  assert.ok(loadPkgIdx > 0, 'Процедура ЗагрузитьПакетНаСервере( must exist');
  const loadPkgBody = bsl.slice(loadPkgIdx, bsl.indexOf('КонецПроцедуры', loadPkgIdx));
  const loadPkgHealCalls = Array.from(loadPkgBody.matchAll(/ВылечитьСправочникСотрудникиПередЗагрузкой\(ОргСсылка\);/gu));
  assert.ok(
    loadPkgHealCalls.length >= 2,
    'ЗагрузитьПакетНаСервере must invoke ВылечитьСправочникСотрудникиПередЗагрузкой both before and after loading documents'
  );

  // 10.8 v13 Regression Gate:
  // (a) Zero stale v11/v12 stamps in app source/public, dynamic /api/1c-loader route + anti-cache headers + Tab4Export1C visible stamp badge
  const loaderRouteSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/app/api/1c-loader/route.ts'), 'utf8');
  assert.match(loaderRouteSrc, /export\s+const\s+dynamic\s*=\s*['"]force-dynamic['"]/u);
  assert.match(loaderRouteSrc, /export\s+const\s+revalidate\s*=\s*0/u);
  assert.match(loaderRouteSrc, /no-store,\s*no-cache,\s*must-revalidate/u);
  assert.match(loaderRouteSrc, /X-Loader-Build-Stamp/u);

  const pageSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/app/page.tsx'), 'utf8');
  assert.match(pageSrc, /export\s+const\s+dynamic\s*=\s*['"]force-dynamic['"]/u);
  assert.match(pageSrc, /export\s+const\s+revalidate\s*=\s*0/u);

  const nextCfgSrc = fs.readFileSync(path.resolve(process.cwd(), 'next.config.mjs'), 'utf8');
  assert.match(nextCfgSrc, /async\s+headers\s*\(\)/u);
  assert.match(nextCfgSrc, /no-store,\s*no-cache,\s*must-revalidate/u);

  const tab4Src = fs.readFileSync(path.resolve(process.cwd(), 'src/components/Tab4Export1C.tsx'), 'utf8');
  assert.match(tab4Src, /BSL_LOADER_BUILD_STAMP/u, 'Tab4Export1C must import BSL_LOADER_BUILD_STAMP directly');
  assert.equal(tab4Src.includes('bp30-schema-303527-v15'), false, 'Tab4Export1C must NOT hardcode v15 stamp string');
  assert.equal(tab4Src.includes('bp30-schema-303527-v14'), false, 'Tab4Export1C must NOT contain old v14 stamp');
  assert.equal(tab4Src.includes('bp30-schema-303527-v13'), false, 'Tab4Export1C must NOT contain old v13 stamp');
  assert.match(tab4Src, /data-testid="bsl-loader-build-stamp"/u, 'Tab4Export1C must render visible build stamp badge');
  assert.match(tab4Src, /\/api\/1c-loader\?/u, 'Tab4Export1C must download fresh BSL via /api/1c-loader');

  // Scan all non-test source files in src/ and public/ to guarantee zero lingering v11/v12/v13/v14 stamps
  const scanNoOldStamps = (dirPath: string) => {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === '.next') continue;
        scanNoOldStamps(full);
      } else if (/\.(ts|tsx|js|mjs|json|bsl)$/i.test(entry.name)) {
        const content = fs.readFileSync(full, 'utf8');
        assert.equal(content.includes('bp30-schema-303527-v11'), false, `Stale v11 stamp found in ${full}`);
        assert.equal(content.includes('bp30-schema-303527-v12'), false, `Stale v12 stamp found in ${full}`);
        assert.equal(content.includes('bp30-schema-303527-v13'), false, `Stale v13 stamp found in ${full}`);
        assert.equal(content.includes('bp30-schema-303527-v14'), false, `Stale v14 stamp found in ${full}`);
        assert.equal(/bp30-schema-303527-v15(?!\.2)/u.test(content), false, `Stale v15.0/v15.1 stamp found in ${full}`);
      }
    }
  };
  scanNoOldStamps(path.resolve(process.cwd(), 'src'));
  scanNoOldStamps(path.resolve(process.cwd(), 'public'));

  // (b) Ironclad БезопасноЗаписатьОбъектСотрудника gate + resilient healer retry with ОбменДанными.Загрузка = Истина + zero silent catches
  const safeSaveEmpIdx = bsl.indexOf('Процедура БезопасноЗаписатьОбъектСотрудника(');
  assert.ok(safeSaveEmpIdx > 0, 'БезопасноЗаписатьОбъектСотрудника must exist');
  const safeSaveEmpBody = bsl.slice(safeSaveEmpIdx, bsl.indexOf('КонецПроцедуры', safeSaveEmpIdx));
  assert.match(safeSaveEmpBody, /МДСотрБезоп\.Реквизиты\.Найти\("ГоловнаяОрганизация"\)/u);
  assert.match(safeSaveEmpBody, /МДСотрБезоп\.Реквизиты\.Найти\("Организация"\)/u);
  assert.match(
    safeSaveEmpBody,
    /Если\s+ЕстьГолОргМД\s+И\s+НЕ\s+ЗначениеЗаполнено\(ОбъектСотр\.ГоловнаяОрганизация\)\s+Тогда\s*\n\s*ВызватьИсключение\("/u,
    'БезопасноЗаписатьОбъектСотрудника must hard-throw refusing .Записать() if ГоловнаяОрганизация is empty even when ОбменДанными.Загрузка = Истина'
  );
  assert.match(safeSaveEmpBody, /ОбъектСотр\.ОбменДанными\.Загрузка\s*=\s*Истина;/u);
  assert.equal(
    findOrCreateEmpBody.includes('НовыйСотр.Записать()'),
    false,
    'НайтиИлиСоздатьФизЛицоИСотрудника must route writes exclusively through БезопасноЗаписатьОбъектСотрудника'
  );
  assert.match(findOrCreateEmpBody, /БезопасноЗаписатьОбъектСотрудника\(НовыйСотр,\s*ОрганизацияСсылка,\s*Ложь\);/u);

  assert.equal(
    healEmpBody.includes('ПЕРВЫЕ 1000 Сотр.Ссылка'),
    false,
    'ВылечитьСправочникСотрудникиПередЗагрузкой must traverse ALL elements of Справочник.Сотрудники without ПЕРВЫЕ 1000 cap'
  );
  assert.match(healEmpBody, /БезопасноЗаписатьОбъектСотрудника\(СотрОбъект,\s*Организация,\s*Ложь\);/u);
  assert.match(healEmpBody, /БезопасноЗаписатьОбъектСотрудника\(СотрОбъектПовт,\s*Организация,\s*Истина\);/u);
  assert.equal(
    /Исключение\s*\n\s*КонецПопытки/u.test(healEmpBody),
    false,
    'ВылечитьСправочникСотрудникиПередЗагрузкой must have ZERO silent Попытка...Исключение blocks'
  );
  assert.match(
    healEmpBody,
    /ДобавитьСтрокуЛога\("\[АВТОЛЕКАРЬ СОТРУДНИКИ\] Проверено: "\s*\+\s*Строка\(ПровереноСотрШт\)\s*\+\s*", восстановлено: "\s*\+\s*Строка\(ИсправленоСотрШт\)\s*\+\s*", ошибок: "\s*\+\s*Строка\(ОшибокСотрШт\)\);/u
  );

  // (c) Duplicate protection for payroll cash RKO (ВыдачаНаличных) & paired PKO (ПолучениеНаличныхВБанке) without JSON amount binding
  const dupKeyIdx = bsl.indexOf('Функция НайтиСтатусДубляПоБизнесКлючу(');
  const dupKeyBody = bsl.slice(dupKeyIdx, bsl.indexOf('КонецФункции', dupKeyIdx));
  assert.match(dupKeyBody, /ЭтоВыплатаЗПКассаПоДню/u);
  assert.match(dupKeyBody, /ИгнорироватьСуммуДубля/u);
  assert.match(
    dupKeyBody,
    /Док\.ВидОперации В \(&СписокВОЗПКасса\) ИЛИ \(Док\.ВидОперации = &ВОПрочийРасходЗП И Док\.СчетУчетаРасчетовСКонтрагентом = &Счет70Дубль\)/u
  );
  assert.match(
    dupKeyBody,
    /Если ЦелСумма > 0 И НЕ ЭтоМесячныйРеглДок И НЕ ИгнорироватьСуммуДубля Тогда/u
  );

  const ensureCashIdx = bsl.indexOf('Функция ОбеспечитьНаличныеВКассеПодВыплатуЗП(');
  const ensureCashBody = bsl.slice(ensureCashIdx, bsl.indexOf('КонецФункции', ensureCashIdx));
  assert.match(
    ensureCashBody,
    /ДопФильтрПКО\.Вставить\("ИгнорироватьСумму",\s*Истина\);/u,
    'Paired auto-PKO must check existing ПолучениеНаличныхВБанке on that day without binding to НедостающаяСумма'
  );
  assert.match(
    loadPkgBody,
    /ДопФильтрДубля\.Вставить\("ЭтоВыплатаЗПКассаПоДню",\s*Истина\);/u,
    'Main package loader must deduplicate payroll cash RKO by day + org + payroll kind without JSON amount binding'
  );
  assert.match(
    loadPkgBody,
    /НайтиСуществующийРучнойДубльДокумента\(ВидМетаРеальный,\s*ОргСсылка,\s*ДатаДокПроверка,\s*КонтрД,\s*СуммаДляСверкиДубля,\s*СотрД,\s*ДопФильтрДубля\)/u
  );

  // =========================================================================
  // 15. v14 Autopilot & Built-in Auditor Contract (Q3–Q4 2026)
  // =========================================================================
  // (a) Form commands & buttons: Подготовить зарплату за период + 4. Дамп ОСВ и Аналитики для аудита
  assert.match(bsl, /КомандаПодготовитьЗарплату/u);
  assert.match(bsl, /КнопкаПодготовитьЗарплату/u);
  assert.match(bsl, /Процедура ПодготовитьЗарплатуЗаПериодНаКлиенте\(Команда\)/u);
  assert.match(bsl, /Функция ПодготовитьЗарплатуЗаПериодНаСервере\(/u);
  const prepPayIdx = bsl.indexOf('Функция ПодготовитьЗарплатуЗаПериодНаСервере(');
  const prepPayBody = bsl.slice(prepPayIdx, bsl.indexOf('КонецФункции', prepPayIdx));
  assert.match(prepPayBody, /Если ТабЧернЗП\.Количество\(\) > 0 И ТабЧернЗП\[0\]\.Проведен Тогда/u);
  assert.match(prepPayBody, /ОбЧернЗП\.Записать\(РежимЗаписиДокумента\.Запись\)/u);
  assert.equal(prepPayBody.includes('РежимЗаписиДокумента.Проведение'), false, 'ПодготовитьЗарплатуЗаПериодНаСервере must create unposted draft, never auto-post over user choice');
  assert.match(prepPayBody, /ПроверитьЗамокПервогоКварталаБазы0\(/u);

  assert.match(bsl, /КомандаДампОСВ/u);
  assert.match(bsl, /КнопкаДампОСВ/u);
  assert.match(bsl, /Процедура СформироватьДампОСВНаКлиенте\(Команда\)/u);
  assert.match(bsl, /Функция СформироватьДампОСВНаСервере\(/u);
  const dumpOsvIdx = bsl.indexOf('Функция СформироватьДампОСВНаСервере(');
  const dumpOsvBody = bsl.slice(dumpOsvIdx, bsl.indexOf('КонецФункции', dumpOsvIdx));
  assert.match(dumpOsvBody, /Хозрасчетный\.ОстаткиИОбороты/u);
  assert.equal(dumpOsvBody.includes('РежимЗаписиДокумента'), false, 'СформироватьДампОСВНаСервере must be strictly read-only on 1C documents');

  // (b) Per-employee payroll cost reflection (Федоров + Иванова -> 26, production -> 20.01 + monthly NG)
  const reflIdx = bsl.indexOf('Процедура ОбновитьСпособыУчетаЗарплатыСотрудниковНаНачалоМесяца(');
  const reflBody = bsl.slice(reflIdx, bsl.indexOf('КонецПроцедуры', reflIdx));
  assert.match(reflBody, /Тип\("КлючИЗначение"\)/u);
  assert.match(reflBody, /ТекущиеКадровыеДанныеСотрудников/u);
  assert.match(reflBody, /Найти\(ФИОНРегУч,\s*"федоров"\)\s*>\s*0/u);
  assert.match(reflBody, /Найти\(ФИОНРегУч,\s*"иванова"\)\s*>\s*0/u);

  // (c) Traffic-light pre-closing verdict + 60/62 split advance check + Q3 charter capital OS + 73.03 RKO
  assert.match(bsl, /\[СВЕТОФОР ЗАКРЫТИЯ: ЗЕЛЕНЫЙ\]/u);
  assert.match(bsl, /\[СВЕТОФОР ЗАКРЫТИЯ: ЖЕЛТЫЙ\]/u);
  assert.match(bsl, /\[СВЕТОФОР ЗАКРЫТИЯ: КРАСНЫЙ\]/u);
  assert.match(bsl, /\[АУДИТ ЗАЧЕТА АВАНСОВ\]/u);
  assert.match(bsl, /Перечисления\.СпособыПоступленияАктивов\.ВкладВУставныйКапитал/u);
  assert.match(bsl, /Лев\(КодДтКасса,\s*2\)\s*=\s*"73"/u);

  // =========================================================================
  // 16. v15 Zero-Defect Q2 Auto-Healer & 6-Invariant Strict Auditor (BSL)
  // =========================================================================
  assert.match(bsl, /КомандаАвтолекарьQ2/u);
  assert.match(bsl, /КнопкаАвтолекарьQ2/u);
  assert.match(bsl, /Процедура АвтолекарьQ2НаКлиенте\(Команда\)/u);
  assert.match(bsl, /Процедура АвтолекарьQ2НаСервере\(\)/u);
  assert.match(bsl, /КомандаЖесткийАудит6Инвариантов/u);
  assert.match(bsl, /КнопкаЖесткийАудит6Инвариантов/u);
  assert.match(bsl, /Процедура ЖесткийАудитАналитикиНаКлиенте\(Команда\)/u);
  assert.match(bsl, /Процедура ЖесткийАудитАналитикиНаСервере\(\)/u);
  assert.match(bsl, /Функция СоздатьВыплатуЗППоРаботникам70\(/u);
  assert.match(bsl, /Процедура ПересчитатьИнвентаризациюНЗППоФакту2001\(/u);
  assert.match(bsl, /Функция СинхронизироватьМетодыПрямыхРасходовНУ2026\(/u);
  assert.match(bsl, /mapping_report_/u);
  assert.match(bsl, /Перечисления\.УровниБюджетов\.ФедеральныйБюджет/u);
  assert.match(bsl, /Перечисления\.УровниБюджетов\.РегиональныйБюджет/u);

  const strictAuditIdx = bsl.indexOf('Процедура ЖесткийАудитАналитикиНаСервере(');
  assert.ok(strictAuditIdx > 0, 'ЖесткийАудитАналитикиНаСервере must exist');
  const strictAuditBody = bsl.slice(strictAuditIdx, bsl.indexOf('КонецПроцедуры', strictAuditIdx));
  assert.equal(strictAuditBody.includes('РежимЗаписиДокумента'), false, 'ЖесткийАудитАналитикиНаСервере must be strictly read-only');
  for (let inv = 1; inv <= 6; inv++) {
    assert.match(strictAuditBody, new RegExp(`\\[ИНВАРИАНТ ${inv}: OK\\]`, 'u'));
  }
  assert.match(strictAuditBody, /\[ЖЕСТКИЙ АУДИТ v15: ПРОЙДЕН \(0 ошибок\)\]/u);

  // =========================================================================
  // 17. v15.1 Clean-April Hotfix Invariants (4 Live 1C Runtime Fixes)
  // =========================================================================
  // 17.1 v15.2 Dynamic metadata ПризнакУчета.Имя lookup (ZERO hardcoded .Налоговый anywhere in BSL) & zero СуммаПРКт in both ДобавитьОдноДвижениеОперацииБух and healer
  assert.equal(/\.\s*Налоговый(?![А-Яа-яЁёA-Za-z0-9_])/u.test(bsl), false, 'Hardcoded .Налоговый must NEVER appear in 3.0.35.27 BSL (read ПризнакУчета.Имя from metadata)');
  const addMovFnIdx = bsl.indexOf('Процедура ДобавитьОдноДвижениеОперацииБух(');
  const addMovFnBody = bsl.slice(addMovFnIdx, bsl.indexOf('КонецПроцедуры', addMovFnIdx));
  assert.match(addMovFnBody, /Метаданные\.РегистрыБухгалтерии\.Хозрасчетный\.Ресурсы\.СуммаНУ\.ПризнакУчета\.Имя/u);
  assert.match(addMovFnBody, /Метаданные\.РегистрыБухгалтерии\.Хозрасчетный\.Ресурсы\.СуммаПР\.ПризнакУчета\.Имя/u);
  assert.match(addMovFnBody, /Движ\.СчетДт\[ИмяПризнакаНУ\]/u);
  assert.match(addMovFnBody, /Движ\.СчетКт\[ИмяПризнакаНУ\]/u);
  assert.match(addMovFnBody, /Движ\.СчетДт\[ИмяПризнакаПР\]/u);
  assert.match(addMovFnBody, /Движ\.СчетКт\[ИмяПризнакаПР\]/u);
  assert.equal(addMovFnBody.includes('Движ.СуммаПРКт = СуммаДвиж'), false, 'ДобавитьОдноДвижениеОперацииБух must never write non-zero СуммаПРКт');
  const healNuFnIdx = bsl.indexOf('Процедура ВылечитьНулевыеСуммыНУВОперацияхБухПериода(');
  const healNuFnBody = bsl.slice(healNuFnIdx, bsl.indexOf('КонецПроцедуры', healNuFnIdx));
  assert.equal(healNuFnBody.includes('ДвЛеч.СуммаПРКт = СумДвЛеч'), false, 'Healer must never write СуммаПРКт');
  assert.match(healNuFnBody, /Метаданные\.РегистрыБухгалтерии\.Хозрасчетный\.Ресурсы\.СуммаНУ\.ПризнакУчета\.Имя/u);
  assert.match(healNuFnBody, /Метаданные\.РегистрыБухгалтерии\.Хозрасчетный\.Ресурсы\.СуммаПР\.ПризнакУчета\.Имя/u);
  assert.match(healNuFnBody, /ДвЛеч\.СчетДт\[ИмяПризнакаНУ\]/u);
  assert.match(healNuFnBody, /ДвЛеч\.СчетКт\[ИмяПризнакаНУ\]/u);
  assert.match(healNuFnBody, /ДвЛеч\.СчетДт\[ИмяПризнакаПР\]/u);
  assert.match(healNuFnBody, /ДвЛеч\.СчетКт\[ИмяПризнакаПР\]/u);

  // 17.2 Zero reserved 1C query keyword table aliases (e.g. "КАК В ") & Вед alias for payroll statements
  assert.equal(/\bКАК\s+В\s+(?:ГДЕ|ПО|ЛЕВОЕ|ПРАВОЕ|ВНУТРЕННЕЕ|УПОРЯДОЧИТЬ)/iu.test(bsl), false, 'Reserved 1C keyword В must never be used as a query table alias');
  assert.match(bsl, /ИЗ Документ\."\s*\+\s*ИмяМДВед\s*\+\s*" КАК Вед ГДЕ НЕ Вед\.ПометкаУдаления/u);

  // 17.3 ПоступлениеНаРасчетныйСчет (ПрочееПоступление) stamped at 20:30:00 (after 20:00:00 ОперацияБух)
  assert.match(
    bsl,
    /ВидСтр\s*=\s*"ПоступлениеНаРасчетныйСчет"\s*И\s*ВидОпЧист\s*=\s*"ПрочееПоступление"[\s\S]{0,80}Дата\(ГД,\s*МД,\s*ДД,\s*20,\s*30,\s*0\)/u
  );

  // 17.4 Автолекарь Q2 & Жесткий аудит: zero Услуги.СтатьяЗатрат, zero base-table Хозрасчетный queries with СубконтоДт1..3/Кт1..3, zero recordset .СубконтоДт1..3
  assert.equal(/СтрУЛ\.СтатьяЗатрат/u.test(bsl), false, 'ПоступлениеТоваровУслуг.Услуги in 3.0.35.27 uses Субконто1..3, never СтатьяЗатрат');
  const q2HealerIdx = bsl.indexOf('Процедура АвтолекарьQ2НаСервере(');
  const q2HealerBody = bsl.slice(q2HealerIdx, bsl.indexOf('КонецПроцедуры', q2HealerIdx));
  assert.match(q2HealerBody, /"Субконто"\s*\+\s*Строка\(ИндСтУсл\)/u);
  assert.equal(/ПрИспр\.Субконто(?:Дт|Кт)[123]|ПрВ\.Субконто(?:Дт|Кт)[123]|ПрСРОЛ\.Субконто(?:Дт|Кт)[123]|Зап68\.Субконто(?:Дт|Кт)[123]/u.test(q2HealerBody), false, 'Accounting recordsets must use .СубконтоДт[ВидСубконто]');
  for (const bslLine of bsl.split('\n')) {
    if (/ИЗ\s+РегистрБухгалтерии\.Хозрасчетный\s+КАК\b/iu.test(bslLine)) {
      assert.equal(
        /Субконто(?:Дт|Кт)[123]/u.test(bslLine),
        false,
        `Base table РегистрБухгалтерии.Хозрасчетный has no СубконтоДт1..3/Кт1..3 columns (use ДвиженияССубконто): ${bslLine}`
      );
    }
  }
});
