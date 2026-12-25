/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction/tree-sitter';
import {
  detectLanguage,
  getSupportedLanguages,
  initGrammars,
  isLanguageSupported,
  loadAllGrammars,
} from '../src/extraction/grammars';
import { describeBslModule, describeForm } from '../src/extraction/bsl-path';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

describe('1C language detection', () => {
  it('detects BSL, metadata, forms, and queries', () => {
    expect(detectLanguage('CommonModules/X/Module.bsl')).toBe('bsl');
    expect(detectLanguage('script.os')).toBe('bsl');
    expect(detectLanguage('Catalogs/X/X.mdo')).toBe('mdo');
    expect(detectLanguage('Catalogs/X/Forms/F/Form.form')).toBe('form');
    expect(detectLanguage('query.sdbl')).toBe('sdbl');
  });

  it('reports 1C languages as supported', () => {
    expect(isLanguageSupported('bsl')).toBe(true);
    expect(isLanguageSupported('mdo')).toBe(true);
    expect(isLanguageSupported('form')).toBe(true);
    expect(getSupportedLanguages()).toContain('bsl');
    expect(getSupportedLanguages()).toContain('mdo');
    expect(getSupportedLanguages()).toContain('form');
  });
});

describe('BSL path identity', () => {
  it('names common, manager, object, and form modules', () => {
    expect(describeBslModule('src/CommonModules/лксОбщегоНазначения/Module.bsl').moduleName).toBe(
      'лксОбщегоНазначения'
    );
    expect(describeBslModule('src/Catalogs/лксЗаявки/ManagerModule.bsl').aliases).toEqual(
      expect.arrayContaining(['Справочники.лксЗаявки', 'Catalogs.лксЗаявки'])
    );
    expect(describeBslModule('src/Catalogs/лксЗаявки/ObjectModule.bsl').moduleName).toBe(
      'Catalog.лксЗаявки'
    );
    expect(
      describeBslModule('src/Catalogs/лксЗаявки/Forms/ФормаЭлемента/Module.bsl').moduleName
    ).toBe('Catalog.лксЗаявки.Form.ФормаЭлемента');
    expect(describeForm('src/Catalogs/лксЗаявки/Forms/ФормаЭлемента/Form.form')).toBe(
      'Catalog.лксЗаявки.Form.ФормаЭлемента'
    );
  });
});

describe('BSL extraction', () => {
  const src = `
&НаСервере
&ИзменениеИКонтроль("ПриСозданииНаСервере")
Процедура лксПриСозданииНаСервере(Отказ, СтандартнаяОбработка) Экспорт
	ВерсионированиеОбъектов.ПриСозданииНаСервере(ЭтотОбъект);
	ЗаполнитьДанныеФормыПоОрганизации();
	Справочники.лксЗаявки.НайтиПоКоду("1");
	Запрос = Новый Запрос;
	Запрос.Текст =
	"ВЫБРАТЬ
	|	Товар.Ссылка
	|ИЗ
	|	Справочник.Номенклатура КАК Товар";
КонецПроцедуры

Функция Служебная()
	Возврат 1;
КонецФункции
`;

  it('extracts exported procedures, calls, extensions, and query tables', () => {
    const result = extractFromSource(
      'Documents/ИзменениеУсловийОплатыОтпускаПоУходуЗаРебенком/Forms/ФормаДокумента/Module.bsl',
      src
    );
    const names = result.nodes.map((n) => n.qualifiedName);
    expect(names).toContain(
      'Document.ИзменениеУсловийОплатыОтпускаПоУходуЗаРебенком.Form.ФормаДокумента::лксПриСозданииНаСервере'
    );
    const exported = result.nodes.find((n) => n.name === 'лксПриСозданииНаСервере');
    expect(exported?.isExported).toBe(true);
    expect(exported?.decorators?.some((d) => d.includes('ИзменениеИКонтроль'))).toBe(true);

    const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
    expect(calls.map((c) => c.referenceName)).toEqual(
      expect.arrayContaining([
        'ВерсионированиеОбъектов::ПриСозданииНаСервере',
        'ЗаполнитьДанныеФормыПоОрганизации',
        'Справочники.лксЗаявки::НайтиПоКоду',
      ])
    );
    expect(calls.map((c) => c.referenceName)).not.toContain('ПриСозданииНаСервере');
    expect(calls.map((c) => c.referenceName)).not.toContain('НайтиПоКоду');

    const refs = result.unresolvedReferences.map((r) => r.referenceName);
    expect(refs).toContain('ПриСозданииНаСервере');
    expect(refs).toContain('Catalog.Номенклатура');
  });
});

describe('EDT metadata and forms', () => {
  it('extracts a catalog, attributes, and type refs', () => {
    const mdo = `<?xml version="1.0" encoding="UTF-8"?>
<mdclass:Catalog>
  <name>лксЗаявки</name>
  <defaultObjectForm>Catalog.лксЗаявки.Form.ФормаЭлемента</defaultObjectForm>
  <attributes uuid="1">
    <name>ПользовательЛК</name>
    <type>
      <types>CatalogRef.ФизическиеЛица</types>
    </type>
  </attributes>
  <tabularSections uuid="2">
    <name>Файлы</name>
    <attributes uuid="3">
      <name>ИмяЭлемента</name>
    </attributes>
  </tabularSections>
</mdclass:Catalog>`;
    const result = extractFromSource('Catalogs/лксЗаявки/лксЗаявки.mdo', mdo);
    expect(result.nodes.some((n) => n.qualifiedName === 'Catalog.лксЗаявки')).toBe(true);
    expect(result.nodes.some((n) => n.qualifiedName === 'Catalog.лксЗаявки.ПользовательЛК')).toBe(
      true
    );
    expect(result.nodes.some((n) => n.qualifiedName === 'Catalog.лксЗаявки.Файлы.ИмяЭлемента')).toBe(
      true
    );
    const refs = result.unresolvedReferences.map((r) => r.referenceName);
    expect(refs).toContain('Catalog.ФизическиеЛица');
    expect(refs).toContain('Catalog.лксЗаявки.Form.ФормаЭлемента');
  });

  it('extracts form event and command handlers', () => {
    const form = `<?xml version="1.0" encoding="UTF-8"?>
<form:Form>
  <handlers>
    <event>OnCreateAtServer</event>
    <name>ПриСозданииНаСервере</name>
  </handlers>
  <formCommands>
    <name>АктуализироватьСейчас</name>
    <action>
      <handler>
        <name>АктуализироватьСейчас</name>
      </handler>
    </action>
  </formCommands>
</form:Form>`;
    const result = extractFromSource(
      'InformationRegisters/лксОчередьАктуализацияИсполнителей/Forms/ListForm/Form.form',
      form
    );
    expect(
      result.nodes.some(
        (n) =>
          n.qualifiedName ===
          'InformationRegister.лксОчередьАктуализацияИсполнителей.Form.ListForm'
      )
    ).toBe(true);
    const refs = result.unresolvedReferences.map((r) => r.referenceName);
    expect(refs).toContain(
      'InformationRegister.лксОчередьАктуализацияИсполнителей.Form.ListForm::ПриСозданииНаСервере'
    );
    expect(refs).toContain(
      'InformationRegister.лксОчередьАктуализацияИсполнителей.Form.ListForm::АктуализироватьСейчас'
    );
  });
});
