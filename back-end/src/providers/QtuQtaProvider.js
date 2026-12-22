'use strict';

const { requestJson, extractArray } = require('./httpClient');

function text(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

// "2026-12-15T10:00:00-03:00" -> "2026-12-15"; "10:00" -> ''
function dateOf(value) {
  return text(value).match(/^(\d{4}-\d{2}-\d{2})T/)?.[1] || '';
}

function previousDay(date) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// estado do QTU-QTA: SEM_ESCALA, ESCALADO, EM_ANDAMENTO ou CONCLUIDO
function adaptService(service) {
  const estado = text(service?.estado || 'SEM_ESCALA').toUpperCase();
  const operador = text(service?.operador);
  return {
    escalado: ['ESCALADO', 'EM_ANDAMENTO', 'CONCLUIDO'].includes(estado),
    emAndamento: estado === 'EM_ANDAMENTO',
    finalizado: estado === 'CONCLUIDO',
    operador,
    valor: operador,
  };
}

// Uma linha do QTU-QTA é uma ROTAÇÃO (chegada + saída). O painel só usa a saída: casa por data + voo de saída,
// na data do dia operacional do QTU-QTA e na data do STD (podem diferir antes das 02:00).
function adaptQtuQtaRecords(record) {
  const flightNumber = text(record?.saida?.voo);
  if (!flightNumber || record.cancelado === true) return [];
  const servicos = { qtu: adaptService(record.qtu), qta: adaptService(record.qta) };
  const dates = new Set([text(record.data), dateOf(record.saida?.std)].filter(Boolean));
  return [...dates].map((date) => ({ date, flight_number: flightNumber, servicos }));
}

// API de integração do WFS-QTUQTA (GET {url}/servicos?data=YYYY-MM-DD, header x-api-key).
// Servidor-a-servidor: no VPS a URL é local (http://127.0.0.1:3026/api/integracao).
class QtuQtaProvider {
  constructor({ url, apiKey, timeoutMs = 25000, fetchImpl = fetch } = {}) {
    this.url = text(url).replace(/\/+$/, '');
    this.apiKey = text(apiKey);
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  isConfigured() {
    return /^https?:\/\//.test(this.url) && Boolean(this.apiKey);
  }

  async getServicos(date) {
    const query = new URLSearchParams({ data: date });
    const payload = await requestJson(`${this.url}/servicos?${query}`, {
      headers: { 'x-api-key': this.apiKey },
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
    });
    return extractArray(payload).flatMap(adaptQtuQtaRecords);
  }

  // Mesmo contrato do RestProvider (slot "rest" do saidasService). O dia do QTU-QTA vira às 02:00,
  // então também lê o dia anterior; o dia pedido vem por último e vence no índice.
  async getDepartureServices(date) {
    if (!this.isConfigured()) return [];
    const [previous, current] = await Promise.allSettled([
      this.getServicos(previousDay(date)),
      this.getServicos(date),
    ]);
    if (current.status === 'rejected') throw current.reason;
    return [...(previous.status === 'fulfilled' ? previous.value : []), ...current.value];
  }
}

module.exports = { QtuQtaProvider, adaptQtuQtaRecords };
