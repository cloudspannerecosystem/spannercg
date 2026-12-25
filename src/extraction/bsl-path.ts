/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * 1C path → module / metadata identity.
 *
 * EDT layouts (`CommonModules/Name/Module.bsl`) and Configurator dumps
 * (`CommonModules/Name/Ext/Module.bsl`) both resolve to the same qualified
 * names so BSL call sites, `.mdo` objects, and `Form.form` handlers meet
 * in the graph.
 */

export interface OneCModuleIdentity {
  /** Graph module name, e.g. `лксОбщегоНазначения` or `Справочники.лксЗаявки`. */
  moduleName: string;
  /** Extra qualified prefixes that call sites may use for the same module. */
  aliases: string[];
  kind:
    | 'common'
    | 'manager'
    | 'object'
    | 'form'
    | 'command'
    | 'recordset'
    | 'unknown';
}

const FOLDER_META: Record<
  string,
  { meta: string; managerRu?: string; managerEn?: string }
> = {
  CommonModules: { meta: 'CommonModule' },
  CommonForms: { meta: 'CommonForm' },
  CommonCommands: { meta: 'CommonCommand' },
  Catalogs: { meta: 'Catalog', managerRu: 'Справочники', managerEn: 'Catalogs' },
  Documents: { meta: 'Document', managerRu: 'Документы', managerEn: 'Documents' },
  InformationRegisters: {
    meta: 'InformationRegister',
    managerRu: 'РегистрыСведений',
    managerEn: 'InformationRegisters',
  },
  AccumulationRegisters: {
    meta: 'AccumulationRegister',
    managerRu: 'РегистрыНакопления',
    managerEn: 'AccumulationRegisters',
  },
  AccountingRegisters: {
    meta: 'AccountingRegister',
    managerRu: 'РегистрыБухгалтерии',
    managerEn: 'AccountingRegisters',
  },
  CalculationRegisters: {
    meta: 'CalculationRegister',
    managerRu: 'РегистрыРасчета',
    managerEn: 'CalculationRegisters',
  },
  ChartsOfCharacteristicTypes: {
    meta: 'ChartOfCharacteristicTypes',
    managerRu: 'ПланыВидовХарактеристик',
    managerEn: 'ChartsOfCharacteristicTypes',
  },
  ChartsOfAccounts: {
    meta: 'ChartOfAccounts',
    managerRu: 'ПланыСчетов',
    managerEn: 'ChartsOfAccounts',
  },
  ChartsOfCalculationTypes: {
    meta: 'ChartOfCalculationTypes',
    managerRu: 'ПланыВидовРасчета',
    managerEn: 'ChartsOfCalculationTypes',
  },
  BusinessProcesses: {
    meta: 'BusinessProcess',
    managerRu: 'БизнесПроцессы',
    managerEn: 'BusinessProcesses',
  },
  Tasks: { meta: 'Task', managerRu: 'Задачи', managerEn: 'Tasks' },
  ExchangePlans: {
    meta: 'ExchangePlan',
    managerRu: 'ПланыОбмена',
    managerEn: 'ExchangePlans',
  },
  DataProcessors: {
    meta: 'DataProcessor',
    managerRu: 'Обработки',
    managerEn: 'DataProcessors',
  },
  Reports: { meta: 'Report', managerRu: 'Отчеты', managerEn: 'Reports' },
  Enums: { meta: 'Enum', managerRu: 'Перечисления', managerEn: 'Enums' },
  Constants: { meta: 'Constant', managerRu: 'Константы', managerEn: 'Constants' },
  DocumentJournals: {
    meta: 'DocumentJournal',
    managerRu: 'ЖурналыДокументов',
    managerEn: 'DocumentJournals',
  },
  HTTPServices: { meta: 'HTTPService' },
  WebServices: { meta: 'WebService' },
};

const QUERY_KIND_TO_META: Record<string, string> = {
  справочник: 'Catalog',
  catalog: 'Catalog',
  документ: 'Document',
  document: 'Document',
  регистрсведений: 'InformationRegister',
  informationregister: 'InformationRegister',
  регистрнакопления: 'AccumulationRegister',
  accumulationregister: 'AccumulationRegister',
  регистрбухгалтерии: 'AccountingRegister',
  accountingregister: 'AccountingRegister',
  регистррасчета: 'CalculationRegister',
  calculationregister: 'CalculationRegister',
  планвидовхарактеристик: 'ChartOfCharacteristicTypes',
  chartofcharacteristictypes: 'ChartOfCharacteristicTypes',
  плансчетов: 'ChartOfAccounts',
  chartofaccounts: 'ChartOfAccounts',
  планвидоврасчета: 'ChartOfCalculationTypes',
  chartofcalculationtypes: 'ChartOfCalculationTypes',
  бизнесспроцесс: 'BusinessProcess',
  бизнеспроцесс: 'BusinessProcess',
  businessprocess: 'BusinessProcess',
  задача: 'Task',
  task: 'Task',
  планобмена: 'ExchangePlan',
  exchangeplan: 'ExchangePlan',
  перечисление: 'Enum',
  enum: 'Enum',
  константа: 'Constant',
  constant: 'Constant',
};

const REF_TYPE_TO_META: Record<string, string> = {
  CatalogRef: 'Catalog',
  DocumentRef: 'Document',
  EnumRef: 'Enum',
  InformationRegisterRef: 'InformationRegister',
  AccumulationRegisterRef: 'AccumulationRegister',
  AccountingRegisterRef: 'AccountingRegister',
  CalculationRegisterRef: 'CalculationRegister',
  ChartOfCharacteristicTypesRef: 'ChartOfCharacteristicTypes',
  ChartOfAccountsRef: 'ChartOfAccounts',
  ChartOfCalculationTypesRef: 'ChartOfCalculationTypes',
  BusinessProcessRef: 'BusinessProcess',
  TaskRef: 'Task',
  ExchangePlanRef: 'ExchangePlan',
};

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function folderMeta(folder: string) {
  return FOLDER_META[folder];
}

/** Metadata object qualified name: `Catalog.лксЗаявки`. */
export function metadataQualifiedName(folder: string, objectName: string): string | null {
  const meta = folderMeta(folder);
  return meta ? `${meta.meta}.${objectName}` : null;
}

/** Map a query table like `Справочник.Номенклатура` to `Catalog.Номенклатура`. */
export function queryTableToMetadata(kind: string, name: string): string | null {
  const meta = QUERY_KIND_TO_META[kind.replace(/\s+/g, '').toLowerCase()];
  return meta ? `${meta}.${name}` : null;
}

/** Map an EDT type like `CatalogRef.ФизическиеЛица` to `Catalog.ФизическиеЛица`. */
export function edtRefToMetadata(typeName: string): string | null {
  const m = /^([A-Za-z]+Ref)\.(.+)$/.exec(typeName.trim());
  if (!m) return null;
  const meta = REF_TYPE_TO_META[m[1]!];
  return meta ? `${meta}.${m[2]}` : null;
}

export function describeBslModule(filePath: string): OneCModuleIdentity {
  const p = normalizePath(filePath);
  const parts = p.split('/').filter(Boolean);
  const file = parts[parts.length - 1] ?? '';

  const idx = (name: string) => parts.lastIndexOf(name);

  // CommonModules/<Name>/Module.bsl  or  .../Ext/Module.bsl
  const cm = idx('CommonModules');
  if (cm >= 0 && parts[cm + 1] && /^(Module|Модуль)\.(bsl|os)$/i.test(file)) {
    const name = parts[cm + 1]!;
    return { moduleName: name, aliases: [name], kind: 'common' };
  }

  const cf = idx('CommonForms');
  if (cf >= 0 && parts[cf + 1]) {
    const name = `CommonForm.${parts[cf + 1]}`;
    return { moduleName: name, aliases: [name], kind: 'form' };
  }

  const cc = idx('CommonCommands');
  if (cc >= 0 && parts[cc + 1]) {
    const name = `CommonCommand.${parts[cc + 1]}`;
    return { moduleName: name, aliases: [name], kind: 'command' };
  }

  for (const folder of Object.keys(FOLDER_META)) {
    if (folder === 'CommonModules' || folder === 'CommonForms' || folder === 'CommonCommands') {
      continue;
    }
    const i = idx(folder);
    if (i < 0 || !parts[i + 1]) continue;
    const objectName = parts[i + 1]!;
    const meta = FOLDER_META[folder]!;
    const formsAt = parts.indexOf('Forms', i);
    const commandsAt = parts.indexOf('Commands', i);

    if (formsAt >= 0 && parts[formsAt + 1]) {
      const formName = `${meta.meta}.${objectName}.Form.${parts[formsAt + 1]}`;
      return { moduleName: formName, aliases: [formName], kind: 'form' };
    }
    if (commandsAt >= 0 && parts[commandsAt + 1]) {
      const cmd = `${meta.meta}.${objectName}.Command.${parts[commandsAt + 1]}`;
      return { moduleName: cmd, aliases: [cmd], kind: 'command' };
    }
    if (/^ManagerModule\.(bsl|os)$/i.test(file) || /^МодульМенеджера\.(bsl|os)$/i.test(file)) {
      const aliases = [
        meta.managerRu ? `${meta.managerRu}.${objectName}` : `${meta.meta}.${objectName}`,
        meta.managerEn ? `${meta.managerEn}.${objectName}` : `${meta.meta}.${objectName}`,
        `${meta.meta}.${objectName}`,
      ];
      return {
        moduleName: aliases[0]!,
        aliases: [...new Set(aliases)],
        kind: 'manager',
      };
    }
    if (/^ObjectModule\.(bsl|os)$/i.test(file) || /^МодульОбъекта\.(bsl|os)$/i.test(file)) {
      const name = `${meta.meta}.${objectName}`;
      return { moduleName: name, aliases: [name], kind: 'object' };
    }
    if (/^RecordSetModule\.(bsl|os)$/i.test(file) || /^МодульНабораЗаписей\.(bsl|os)$/i.test(file)) {
      const name = `${meta.meta}.${objectName}.RecordSet`;
      return { moduleName: name, aliases: [name], kind: 'recordset' };
    }
    if (/^ValueManagerModule\.(bsl|os)$/i.test(file)) {
      const name = `${meta.meta}.${objectName}`;
      return { moduleName: name, aliases: [name], kind: 'object' };
    }
  }

  const base = file.replace(/\.(bsl|os)$/i, '') || 'Module';
  return { moduleName: base, aliases: [base], kind: 'unknown' };
}

export function describeMdoObject(filePath: string, objectName: string): string {
  const p = normalizePath(filePath);
  const parts = p.split('/').filter(Boolean);
  for (const folder of Object.keys(FOLDER_META)) {
    const i = parts.lastIndexOf(folder);
    if (i >= 0) {
      const meta = FOLDER_META[folder]!;
      return `${meta.meta}.${objectName}`;
    }
  }
  return objectName;
}

export function describeForm(filePath: string): string {
  const fakeModule = normalizePath(filePath).replace(/Form\.form$/i, 'Module.bsl');
  return describeBslModule(fakeModule).moduleName;
}

/** Convert a dotted 1C call `A.B.C` into the resolver form `A.B::C`. */
export function callRefName(callee: string): string {
  const trimmed = callee.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0) return trimmed;
  return `${trimmed.slice(0, lastDot)}::${trimmed.slice(lastDot + 1)}`;
}
