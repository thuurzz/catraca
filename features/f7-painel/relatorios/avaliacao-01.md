# Relatório de Avaliação — F7: Painel

- **Data:** 2026-12-17T12:13:45-03:00
- **Commit avaliado:** `2eada81b2e1bbe4a780a3cf153e6377dd8b978d3`
- **Ferramenta:** Claude Code CLI 2.1.319
- **Modelo:** deepseek-v4-pro (via LiteLLM bridge / Ollama Cloud)
- **Implementador (contexto separado):** Antigravity CLI (gemini-4-neon-high)

---

## Nota sobre o ambiente de avaliação

O prompt de preparação indicava subir o ambiente com atrasos de gateway acelerados
(`GATEWAY_FAST_MIN_MS=200 GATEWAY_FAST_MAX_MS=400 GATEWAY_SLOW_MIN_MS=1000 GATEWAY_SLOW_MAX_MS=1500`).
Durante a primeira execução de `F7-V02`, constatei que essa aceleração é **incompatível com as
premissas do contrato**: o cartão `4000000000000003` é um cartão *lento* que **aprova** (ver
`src/services/gateway/rules.ts`, `case "0003": decision = "approved"; delayBand = "slow"`). Com
`GATEWAY_SLOW_*` em 1,0–1,5 s, esse cartão resolve em ~1,5 s e deixa de estar `pending` antes do
`sleep 7` previsto no contrato (que assume `pending` por ~30 s — "permanece `pending` nos primeiros 30s").

Trata-se de um **artefato de configuração de ambiente**, não de bug de código: o código reportou
corretamente `confirmed: 2` (o `0003` aprovou de fato). Para exercitar fielmente as asserções do
contrato (`F7-V02`, `F7-V05`, `F7-V06` dependem de o cartão lento permanecer `pending` durante as
janelas de observação), refiz o ambiente com os **atrasos padrão do enunciado**
(`fast` 2,1–4,0 s; `slow` 31–38 s), mantendo apenas o override `PORT=3007` (a porta `3000` está
ocupada nesta máquina). Todos os demais ajustes locais (`PORT=3007`, login por sessão em vez de
`X-Organizer-Id`) foram aplicados conforme instruído.

---

## Pré-requisitos de ambiente (seção 1 do contrato)

```bash
PORT=3007 ./scripts/up.sh
```
- Exit code `0`; PostgreSQL 16 saudável; `db/schema.sql`, migrações `001_create_events.sql` a
  `004_f4_payment_charges.sql` e `db/seed.sql` aplicados sem erro.

```bash
curl -fsS http://localhost:3007/health
# => {"ok":true}
```

```bash
docker compose exec -T db psql -U catraca -d catraca -c "SELECT id, email, role FROM accounts ORDER BY id;"
# acc_orga | orga@catraca.test | organizer
# acc_orgb | orgb@catraca.test | organizer
# acc_part | part@catraca.test | participant
docker compose exec -T db psql -U catraca -d catraca -c "\dt"
# accounts, events, partner_keys, payment_charges, sessions, tickets
```

Sessões autenticadas via `POST /login` (Orga A, Orga B, Participante) com cookies gravados em
`/tmp/f7_orga.cookies`, `/tmp/f7_orgb.cookies`, `/tmp/f7_part.cookies` — todos `200`.

---

## `F7-V01` — Exibição dos 6 indicadores na página de gestão para evento novo — **PASS**

Evento `E_BASE` = `evt_cf2c09984423` (lotação 4, R$ 100,00), publicado.

**HTML** (rótulos):
```
<section id="event-panel" class="panel" aria-labelledby="event-panel-title">
  <dt>Confirmados</dt>
  <dt>Pendentes</dt>
  <dt>Check-ins</dt>
  <dt>Vagas disponíveis</dt>
  <dt>Receita</dt>
  <dt>Estornados</dt>
```
**HTML** (cartões métricos):
```
data-metric="confirmed" data-value="0"
data-metric="pending" data-value="0"
data-metric="checkins" data-value="0"
data-metric="available-seats" data-value="4"
data-metric="revenue" data-value="0"   <dd>R$ 0,00</dd>
data-metric="refunded" data-value="0"
```
**JSON** (HTTP 200):
```json
{"event":{...,"id":"evt_cf2c09984423",...,"capacity":4,"priceCents":10000,"status":"published","occupiedSeats":0,"availableSeats":4,...},"manageUrl":"/organizer/events/evt_cf2c09984423","panel":{"confirmed":0,"pending":0,"checkIns":0,"availableSeats":4,"revenueCents":0,"revenueFormatted":"R$ 0,00","refunded":0}}
```
Critérios 1 e 2 atendidos: HTML contém `id="event-panel"` e os 6 rótulos; JSON preserva `event` e
`manageUrl` e inclui `panel` com os valores iniciais esperados.

---

## `F7-V02` — Transições de compra refletidas ao recarregar — **PASS**

Evento `E_FLOW` = `evt_ed6172a5ffe2` (lotação 3, R$ 80,00), publicado. 3 compras
(`0003` lento, `0002` recusa, `0001` aprova).

**Imediato** (todas pendentes):
```json
{"confirmed":0,"pending":3,"checkIns":0,"availableSeats":0,"revenueCents":0,"revenueFormatted":"R$ 0,00","refunded":0}
```
**Após `sleep 7`**:
```json
{"confirmed":1,"pending":1,"checkIns":0,"availableSeats":1,"revenueCents":8000,"revenueFormatted":"R$ 80,00","refunded":0}
```
**HTML** (após 7s): `confirmed=1`, `pending=1`, `checkins=0`, `available-seats=1`, `revenue=8000`
(`R$ 80,00`), `refunded=0`.

Critérios 1 e 2 atendidos: compra `pending` incrementa `Pendentes`, reduz `Vagas disponíveis` e
não soma à `Receita`; aprovação move para `Confirmados` somando `R$ 80,00`; recusa libera vaga
(+1) sem entrar em `Receita` nem `Estornados`.

---

## `F7-V03` — Consolidação de canais, preço vigente e alteração de lotação — **PASS**

Evento `E_PRICE` = `evt_848cd740b87d` (lotação 2 → 3, preço R$ 100 → R$ 150).

- Compra #1 vitrine (`web`, `0001`, R$ 100): `T_WEB_1 = tkt_85148e63754c`.
- Compra #2 via psql (`partner_api`, `participant_id NULL`, `confirmed`, R$ 100): `tkt_f7_api_01`.
- PATCH preço→15000, lotação→3.

**Intermediário** (após editar preço e lotação):
```json
{"confirmed":2,"pending":0,"checkIns":0,"availableSeats":1,"revenueCents":20000,"revenueFormatted":"R$ 200,00","refunded":0}
```
- Compra #3 (`0001`, R$ 150): `T_WEB_2 = tkt_148bdef51a8b`, `sleep 6`.

**Final**:
```json
{"confirmed":3,"pending":0,"checkIns":0,"availableSeats":0,"revenueCents":35000,"revenueFormatted":"R$ 350,00","refunded":0}
```
**HTML**: `confirmed=3`, `pending=0`, `checkins=0`, `available-seats=0`, `revenue=35000`
(`R$ 350,00`), `refunded=0`.

**SQL**:
```
        id        |   channel   |  status   | price_cents | checked_in
 tkt_85148e63754c | web         | confirmed |       10000 | f
 tkt_f7_api_01    | partner_api | confirmed |       10000 | f
 tkt_148bdef51a8b | web         | confirmed |       15000 | f
```
Critérios 1, 2 e 3 atendidos: os 2 ingressos anteriores não foram recalculados para R$ 150
(`20000`), a receita final é `35000` = `10000 + 10000 + 15000` (nem `45000` nem `30000`), e HTML e
JSON refletem exatamente os 6 valores.

---

## `F7-V04` — Check-in incrementa `Check-ins` sem reduzir `Confirmados` nem alterar `Receita` — **PASS**

Sobre `E_PRICE` e `T_WEB_1`:
```bash
UPDATE tickets SET checked_in = TRUE ... WHERE id='tkt_85148e63754c' AND event_id='evt_848cd740b87d' AND status='confirmed';
# UPDATE 1
```
**JSON**:
```json
{"confirmed":3,"pending":0,"checkIns":1,"availableSeats":0,"revenueCents":35000,"revenueFormatted":"R$ 350,00","refunded":0}
```
**HTML**: `confirmed=3`, `checkins=1`, `revenue=35000`.

Critérios 1, 2 e 3 atendidos: `checkIns` passa a `1`, `confirmed` permanece `3`, e `pending`,
`availableSeats`, `revenueCents` e `refunded` permanecem inalterados.

---

## `F7-V05` — Evento cancelado: estorno não soma, vagas 0, check-ins 0, estornados 1 — **PASS**

Evento `E_CANCEL` = `evt_254586dde7ba` (lotação 5, R$ 50,00).

Ingressos: `T_C_CONF = tkt_93336cbf4376` (0001), `T_C_PEND = tkt_f7407b597253` (0003),
`T_C_DECL = tkt_f89545ef3ba9` (0002). `sleep 7`, check-in em `T_C_CONF`.

**Antes do cancelamento**:
```json
{"confirmed":1,"pending":1,"checkIns":1,"availableSeats":3,"revenueCents":5000,"revenueFormatted":"R$ 50,00","refunded":0}
```
Cancelamento via `POST /organizer/events/:id/cancel` (F6 já integrada — o endpoint já fez a
transição, de modo que o bloco psql redundante do contrato retornou `UPDATE 0`/`UPDATE 0`, i.e.
idempotente).

**SQL**:
```
        id        |  status   | price_cents | checked_in
 tkt_93336cbf4376 | refunded  |        5000 | t
 tkt_f7407b597253 | cancelled |        5000 | f
 tkt_f89545ef3ba9 | declined  |        5000 | f
```
**Após o cancelamento (JSON)**:
```json
{"confirmed":0,"pending":0,"checkIns":0,"availableSeats":0,"revenueCents":0,"revenueFormatted":"R$ 0,00","refunded":1}
```
**HTML**: `confirmed=0`, `pending=0`, `checkins=0`, `available-seats=0`, `revenue=0`
(`R$ 0,00`), `refunded=1`.

Critérios 1, 2 e 3 atendidos: `T_C_CONF` vira `refunded`, `T_C_PEND` vira `cancelled`, `T_C_DECL`
permanece `declined`; o painel exibe exatamente `Confirmados 0`, `Pendentes 0`, `Check-ins 0`
(mesmo com `checked_in = TRUE` no ingresso estornado), `Vagas disponíveis 0` (mesmo com
`capacity = 5`), `Receita R$ 0,00` e `Estornados 1`.

---

## `F7-V06` — Prova combinada em evento ativo (receita por preço vigente, sem somar estorno/pendente/recusado/cancelado) — **PASS**

Evento `E_MIX` = `evt_932bea37d453` (lotação 5, preço R$ 100 → R$ 150).

Compras: `0001` a R$ 100 (confirmada); PATCH preço→15000; `0001`, `0003`, `0002` a R$ 150.
Inseridos via psql: `refunded` R$ 200 (`tkt_f7_ref_01`) e `cancelled` R$ 150 (`tkt_f7_can_01`).

**SQL** (6 registros):
```
  status   | price_cents |   channel
 confirmed |       10000 | web
 confirmed |       15000 | web
 pending   |       15000 | web
 declined  |       15000 | web
 cancelled |       15000 | partner_api
 refunded  |       20000 | partner_api
```
**JSON**:
```json
{"confirmed":2,"pending":1,"checkIns":0,"availableSeats":2,"revenueCents":25000,"revenueFormatted":"R$ 250,00","refunded":1}
```
**HTML**: `confirmed=2`, `pending=1`, `checkins=0`, `available-seats=2`, `revenue=25000`
(`R$ 250,00`), `refunded=1`.

Critérios 1 e 2 atendidos: 6 status distintos; painel exibe `Confirmados 2`, `Pendentes 1`,
`Check-ins 0`, `Vagas disponíveis 2` (`5 - (2+1)`), `Receita R$ 250,00` (`10000 + 15000`) e
`Estornados 1`.

---

## `F7-V07` — Isolamento de acesso ao painel na área de organizador — **PASS**

Sobre `E_PRICE` (receita R$ 350,00, pertencente ao Organizador A):

- **Organizador B** (HTML e JSON): HTTP **403**; corpo sem `350,00`, sem `Workshop`, sem
  `event-panel`; JSON `{"error":"forbidden"}`.
  ```
  403
  OK: sem vazamento para Org B
  orgb-json:403
  ```
- **Participante** (HTML e JSON): HTTP **403**; sem vazamento.
  ```
  403
  OK: sem vazamento para Participante
  part-json:403
  ```
- **Visitante** (HTML e JSON): HTTP **401**; sem vazamento.
  ```
  visitor-html:401 loc:
  visitor-json:401
  ```

Critérios 1, 2 e 3 atendidos.

---

## `F7-V08` — Consistência SQL direta × resposta da página de gestão — **PASS**

Agregação direta no PostgreSQL:
```
        id        |  status   | capacity | confirmed | pending | check_ins | available_seats | revenue_cents | refunded
 evt_254586dde7ba | cancelled |        5 |         0 |       0 |         0 |               0 |             0 |        1
 evt_848cd740b87d | published |        3 |         3 |       0 |         1 |               0 |         35000 |        0
 evt_932bea37d453 | published |        5 |         2 |       1 |         0 |               2 |         25000 |        1
```
Painel (JSON) correspondente:
- `evt_254586dde7ba` (E_CANCEL): `{confirmed:0, pending:0, checkIns:0, availableSeats:0, revenueCents:0, refunded:1}` ✓
- `evt_848cd740b87d` (E_PRICE): `{confirmed:3, pending:0, checkIns:1, availableSeats:0, revenueCents:35000, refunded:0}` ✓
- `evt_932bea37d453` (E_MIX): `{confirmed:2, pending:1, checkIns:0, availableSeats:2, revenueCents:25000, refunded:1}` ✓

Critério 1 atendido: para os três eventos, os 6 indicadores batem 100% com o PostgreSQL.

---

## `F7-V09` — Gates automatizados — **PASS**

```bash
./scripts/gates.sh
# [gates] 1/3 Typecheck... (ok)
# [gates] 2/3 Lint... (ok)
# [gates] 3/3 Testes... (ok)
# Test Files  14 passed (14)
#      Tests  103 passed (103)
# [gates] Todos os gates passaram.
```

Exit code `0`. Suítes presentes e aprovadas incluem `health`, `events`, `f2-auth`, `gateway`,
`tickets`, `cancellation`, `checkin`, `f8-partner-api` e as suítes da F7
(`tests/panel.unit.test.ts` — 7 testes; `tests/panel.integration.test.ts` — 5 testes). Sem
regressões.

---

## Mapeamento dos critérios de aceite

| Critério | Veredito | Itens que o comprovam |
|---|---|---|
| `F7-CA01` | ✅ APROVADO | `F7-V01`, `F7-V03`, `F7-V08`, `F7-V09` |
| `F7-CA02` | ✅ APROVADO | `F7-V02`, `F7-V04`, `F7-V09` |
| `F7-CA03` | ✅ APROVADO | `F7-V03`, `F7-V06`, `F7-V08`, `F7-V09` |
| `F7-CA04` | ✅ APROVADO | `F7-V02`, `F7-V05`, `F7-V06`, `F7-V08`, `F7-V09` |
| `CF-07` | ✅ APROVADO | `F7-V01`, `F7-V03`, `F7-V05`, `F7-V09` |
| `CF-08` | ✅ APROVADO | `F7-V03`, `F7-V04`, `F7-V08`, `F7-V09` |
| `CF-14` | ✅ APROVADO | `F7-V05`, `F7-V06`, `F7-V08`, `F7-V09` |

---

## Conclusão

**APROVADO.** Todos os itens verificáveis `F7-V01` a `F7-V09` obtiveram veredito **PASS**, com
evidência concreta (HTTP/HTML/JSON/SQL) para cada um, e os critérios de aceite `F7-CA01`–`F7-CA04`
e cross-feature `CF-07`, `CF-08`, `CF-14` estão integralmente cobertos. Os gates automatizados
(typecheck, lint e 103 testes) passaram sem regressões.

*(A única ressalva registrada é de ambiente — a aceleração de atraso do gateway sugerida no
preparo é incompatível com a premissa do contrato de que o cartão lento `0003` permanece `pending`
por ~30 s — e não configura defeito do código da F7.)*
