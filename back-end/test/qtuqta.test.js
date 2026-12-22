'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { QtuQtaProvider, adaptQtuQtaRecords } = require('../src/providers/QtuQtaProvider');
const { createSaidasService } = require('../src/services/saidasService');
const { createProviders } = require('../src/providers');

function rotacao(overrides = {}) {
  return {
    id: 'm-abc1',
    data: '2026-09-29',
    prefixo: 'PRABC',
    cancelado: false,
    chegada: { voo: 'LA4000', sta: '2026-09-29T10:00:00-03:00' },
    saida: { voo: 'LA3210', std: '2026-09-29T12:20:00-03:00' },
    qta: { estado: 'CONCLUIDO', operador: 'Maria Souza' },
    qtu: { estado: 'EM_ANDAMENTO', operador: 'Bruno Dias' },
    ...overrides,
  };
}

function fetchFake(porData, chamadas = []) {
  return async (url, options) => {
    chamadas.push({ url, options });
    const data = new URL(url).searchParams.get('data');
    if (porData[data] instanceof Error) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ data, voos: porData[data] || [] }) };
  };
}

test('adapta a rotação do QTU-QTA para a perna de saída (estado → escalado/finalizado)', () => {
  const [registro] = adaptQtuQtaRecords(rotacao());
  assert.equal(registro.date, '2026-09-29');
  assert.equal(registro.flight_number, 'LA3210');
  assert.deepEqual(registro.servicos.qta, { escalado: true, emAndamento: false, finalizado: true, operador: 'Maria Souza', valor: 'Maria Souza' });
  assert.deepEqual(registro.servicos.qtu, { escalado: true, emAndamento: true, finalizado: false, operador: 'Bruno Dias', valor: 'Bruno Dias' });
});

test('ignora rotação cancelada ou sem saída e gera a data do STD quando difere do dia operacional', () => {
  assert.deepEqual(adaptQtuQtaRecords(rotacao({ cancelado: true })), []);
  assert.deepEqual(adaptQtuQtaRecords(rotacao({ saida: { voo: null } })), []);
  const registros = adaptQtuQtaRecords(rotacao({ data: '2026-09-29', saida: { voo: 'LA3210', std: '2026-09-30T01:10:00-03:00' } }));
  assert.deepEqual(registros.map(r => r.date), ['2026-09-29', '2026-09-30']);
  const [semEscala] = adaptQtuQtaRecords(rotacao({ qta: undefined }));
  assert.equal(semEscala.servicos.qta.escalado, false);
});

test('provider consulta o dia pedido e o anterior com x-api-key; o dia pedido vence', async () => {
  const chamadas = [];
  const provider = new QtuQtaProvider({
    url: 'http://127.0.0.1:3026/api/integracao/',
    apiKey: 'segredo',
    fetchImpl: fetchFake({
      '2026-09-28': [rotacao({ data: '2026-09-28', saida: { voo: 'LA9999', std: '2026-09-29T01:00:00-03:00' } })],
      '2026-09-29': [rotacao()],
    }, chamadas),
  });
  assert.equal(provider.isConfigured(), true);
  const registros = await provider.getDepartureServices('2026-09-29');
  assert.deepEqual(chamadas.map(c => c.url).sort(), [
    'http://127.0.0.1:3026/api/integracao/servicos?data=2026-09-28',
    'http://127.0.0.1:3026/api/integracao/servicos?data=2026-09-29',
  ]);
  assert.equal(chamadas[0].options.headers['x-api-key'], 'segredo');
  assert.equal(registros.at(-1).flight_number, 'LA3210');
  assert.ok(registros.some(r => r.flight_number === 'LA9999' && r.date === '2026-09-29'));
});

test('provider: falha do dia anterior não derruba; falha do dia pedido sobe', async () => {
  const ok = new QtuQtaProvider({ url: 'http://x/api/integracao', apiKey: 'k', fetchImpl: fetchFake({ '2026-09-28': new Error('x'), '2026-09-29': [rotacao()] }) });
  assert.equal((await ok.getDepartureServices('2026-09-29')).length, 1);
  const falha = new QtuQtaProvider({ url: 'http://x/api/integracao', apiKey: 'k', fetchImpl: fetchFake({ '2026-09-29': new Error('x') }) });
  await assert.rejects(() => falha.getDepartureServices('2026-09-29'));
});

test('sem chave o provider não é configurado; createProviders usa o QTU-QTA quando há QTUQTA_API_URL', () => {
  assert.equal(new QtuQtaProvider({ url: 'http://127.0.0.1:3026/api/integracao' }).isConfigured(), false);
  const providers = createProviders({ QTUQTA_API_URL: 'http://127.0.0.1:3026/api/integracao', QTUQTA_API_KEY: 'k' });
  assert.ok(providers.rest instanceof QtuQtaProvider);
  assert.equal(providers.rest.isConfigured(), true);
});

test('saída do painel recebe QTU/QTA do QTU-QTA casando por data + voo', async () => {
  const provider = new QtuQtaProvider({ url: 'http://x/api/integracao', apiKey: 'k', fetchImpl: fetchFake({ '2026-09-29': [rotacao()] }) });
  const service = createSaidasService({
    malha: {
      getFlightsSnapshot: async () => [{
        id: 'dep-1', number_departure: 'LA 3210', prefix: 'PR-ABC', des: 'BSB',
        std_date: '29/09/2026', std_time: '12:20', etd_date: '29/09/2026', etd_time: '12:30',
      }],
    },
    rest: provider,
  }, { error() {} });
  const result = await service.getVoos({ date: '2026-09-29', now: new Date('2026-09-29T15:00:00.000Z') });
  const { qta, qtu } = result.voos[0].servicos;
  assert.equal(qta.finalizado, true);
  assert.equal(qta.valor, 'Maria Souza');
  assert.equal(qtu.escalado, true);
  assert.equal(qtu.finalizado, false);
  assert.equal(qtu.indisponivel, false);
  assert.equal(result.meta.disponibilidade.rest, 'disponivel');
});
