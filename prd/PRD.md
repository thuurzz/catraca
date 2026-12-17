# PRD — Catraca (MVP)

> **Projeto:** Catraca — Plataforma de venda de ingressos para eventos pequenos  
> **Metodologia:** Spec-Driven Development (SDD) — Módulo *Desenvolvimento em modo agente*  
> **Status:** Aprovado para especificação das features (Spec, Plano e Contrato)  
> **Artefato:** `prd/PRD.md`

---

## 1. Visão Geral e Contexto

A **Catraca** é uma plataforma para venda de ingressos de eventos pequenos (shows em bar, workshops, meetups). O produto conecta organizadores que criam e operam seus eventos, visitantes e participantes que compram ingressos pela vitrine web, e parceiros externos que vendem ingressos via API HTTP com contrato fixo.

O principal risco deste produto não está em fazer cada tela ou rota funcionar isoladamente, mas em manter **invariantes de negócio consistentes na fronteira entre features** — especificamente:

- **Lotação sob concorrência:** nunca vender mais ingressos do que a lotação do evento, mesmo sob picos simultâneos de compras na vitrine e na API (`R05`, `R07`).
- **Ciclo de vida assíncrono do pagamento:** responder compras imediatamente como pendentes enquanto já reservam vaga, e reconciliar aprovações/recusas tardias do gateway sem violar cancelamentos já ocorridos (`R06`, `R08`, `R11`).
- **Consistência operacional e financeira:** impedir entrada em eventos cancelados (`R10`, `R11`), calcular receita apenas de ingressos confirmados pelo preço vigente no momento de cada compra (`R03`, `R12`) e garantir isolamento estrito entre organizadores (`R13`).

Este PRD decompõe o MVP em **8 features (`F1` a `F8`)**, define os contratos **Provê / Consome** entre elas, fixa o **grafo de dependências e as waves de entrega**, estabelece os **critérios de aceite por feature e cross-feature**, garante rastreabilidade integral de todas as regras de negócio (**`R01` a `R13`**) e explicita o que está **fora de escopo**.

---

## 2. Perfis de Usuário e Modelo Canônico de Estados

### 2.1 Perfis de Usuário

| Perfil | Autenticação | Responsabilidades e limites |
|---|---|---|
| **Visitante** | Sem login | Visualiza a vitrine pública com eventos publicados e não cancelados (`R02`). Não acessa área de organizador (`R13`). |
| **Participante** | Cadastro próprio (nome, e-mail e senha), login e logout | Compra 1 ingresso por operação na vitrine (`R06`) e consulta os próprios ingressos em **"Meus ingressos"** (`R09`). Não acessa área de organizador (`R13`). |
| **Organizador** | Contas criadas exclusivamente via seed (sem auto-cadastro), login e logout | Cria, edita, publica e cancela apenas os próprios eventos, realiza check-in e consulta o painel na página de gestão (`R01`–`R04`, `R10`–`R13`). |
| **Parceiro** | Header HTTP `X-Api-Key` | Lista eventos à venda, cria compras de 1 ingresso e consulta ingressos de qualquer canal pela API de parceiros (contrato fixo). Compras pela API não ficam vinculadas a contas de participante, mas contam em lotação, painel, check-in e cancelamento. |

### 2.2 Estados do Evento

| Estado | Rótulo na interface | Descrição e transições permitidas |
|---|---|---|
| `draft` | Rascunho | Estado inicial obrigatório ao criar um evento (`R02`). Fora da vitrine e da API; não aceita compras. Pode ser editado (`R01`) e publicado (`draft → published`). |
| `published` | Publicado | Visível na vitrine e na listagem da API; aceita compras enquanto houver vagas disponíveis (`R02`, `R05`–`R07`). Pode ser editado respeitando `R01`/`R03` e pode ser cancelado (`published → cancelled`). |
| `cancelled` | Cancelado | Estado terminal e **irreversível** (`R11`). Sai da vitrine e da API, zera vagas disponíveis (`R05`), bloqueia compras, edição e republicação, e dispara transição dos ingressos (`R11`). |

### 2.3 Status do Ingresso

Na interface web aparece o **rótulo** (pt-BR); na API de parceiros aparece o **valor** (inglês). Ter passado pelo check-in **não é um status**: é um atributo booleano à parte (`checkedIn` na API).

| Rótulo (UI) | Valor (API) | Significado | Ocupa vaga (`R05`)? | Entra na receita (`R12`)? | Terminal? |
|---|---|---|---|---|---|
| `pendente` | `pending` | Compra criada, aguardando resposta do gateway (`R06`) | Sim | Não | Não |
| `confirmado` | `confirmed` | Pagamento aprovado pelo gateway (`R08`) | Sim | Sim (preço da compra) | Não (pode virar `refunded` no cancelamento do evento) |
| `recusado` | `declined` | Pagamento recusado pelo gateway; vaga liberada (`R08`) | Não | Não | Sim |
| `cancelado` | `cancelled` | Estava `pending` quando o evento foi cancelado (`R11`) | Não | Não | Sim |
| `estornado` | `refunded` | Estava `confirmed` quando o evento foi cancelado (`R11`) | Não | Não | Sim |

**Transições válidas de status do ingresso:**
- Criação da compra: `∅ → pending` (`R06`).
- Resposta do gateway (somente se o ingresso ainda estiver `pending` e o evento não estiver cancelado): `pending → confirmed` ou `pending → declined` (`R08`, `R11`).
- Cancelamento do evento (em até 10 segundos): `pending → cancelled` e `confirmed → refunded` (`R11`).
- Respostas tardias do gateway sobre ingressos em estado terminal (`cancelled`, `refunded`, `declined`) são ignoradas (`R11`).
- Check-in (`R10`): altera exclusivamente `checkedIn: false → true` em ingresso `confirmed` de evento não cancelado, mantendo o status `confirmed`.

### 2.4 Catálogo de Referência das Regras de Negócio (`R01`–`R13`)

| ID | Resumo da regra | Feature(s) principal(is) |
|---|---|---|
| **R01** | Campos do evento (nome, data/hora início no futuro ao criar e editar, local, lotação inteira ≥ 1, preço em reais > 0). | F1 |
| **R02** | Evento nasce como rascunho; só publicado e não cancelado aparece na vitrine/API e aceita compras. | F1, F3, F8 |
| **R03** | Lotação nunca menor que vagas ocupadas (`R05`); mudança de preço vale só para compras posteriores. | F1, F3, F7 |
| **R04** | Página de gestão com URL própria para editar, publicar, cancelar, fazer check-in e ver painel. | F1 (hospeda F5, F6, F7) |
| **R05** | Vagas ocupadas = `pending + confirmed`; disponíveis = `lotação - ocupadas` (ou `0` em evento cancelado). | F3, F1, F6, F7, F8 |
| **R06** | Compra de 1 ingresso (vitrine ou API) nasce `pending`, já ocupa vaga e responde sem esperar gateway. | F3, F4, F8 |
| **R07** | Sem vaga: vitrine exibe `Ingressos esgotados` e API retorna `409 sold_out`; ocupação nunca ultrapassa lotação sob concorrência. | F3, F8 |
| **R08** | Gateway aprova → `confirmed`; recusa → `declined` e libera a vaga. | F3, F4 |
| **R09** | Código único por ingresso; "Meus ingressos" exibe evento, status e código de cada ingresso do participante. | F3, F5, F8 |
| **R10** | Check-in na página de gestão avalia as 5 situações em ordem exata e exibe a mensagem literal correspondente. | F5 |
| **R11** | Cancelamento de evento publicado é irreversível; sai da vitrine/API; bloqueia venda/edição/republicação; em até 10s `confirmed → refunded` e `pending → cancelled`; resposta tardia do gateway não altera status. | F6, F3, F8 |
| **R12** | Painel na página de gestão exibe os 6 indicadores (vitrine + API), com receita baseada no preço vigente de cada compra confirmada. | F7, F3 |
| **R13** | Na área de organizador, cada organizador só vê e opera os próprios eventos (inclusive via URL direta); participante e visitante não acessam a área. | F2 (transversal a F1, F5, F6, F7) |

---

## 3. Divisão em Features e Contratos Provê / Consome

O MVP é composto por exatamente **8 features**. Cada feature terá sua própria pasta (`features/fN-.../`) contendo `spec.md`, `plano.md`, `contrato.md` e relatórios de avaliação independentes.

### 3.1 Visão Geral das Features

| ID | Feature | Wave | Regras | Consome (dependências do grafo) | Provê (resumo) |
|---|---|---|---|---|---|
| **F1** | Eventos | Wave 0 | R01, R02, R03, R04 | *(nenhuma — folha)* | Entidade evento, estados (`draft`/`published`/`cancelled`), CRUD/edição com validação, vitrine base e estrutura da página de gestão com URL própria. |
| **F2** | Contas e Acesso | Wave 0 | R13 | *(nenhuma — folha)* | Perfis (visitante/participante/organizador), seed de contas, cadastro/login/logout de participante, login/logout de organizador, sessão e guarda de autorização/isolamento por organizador. |
| **F3** | Compras e Vagas | Wave 1 | R05, R06, R07, R08, R09 | **F1** (evento), **F4** (gateway) | Fluxo transacional de compra de 1 ingresso (vitrine + serviço para API), reserva atômica de vaga sob concorrência, `sold_out`, snapshot de preço, código único, resolução assíncrona do gateway e tela "Meus ingressos". |
| **F4** | Gateway de Pagamento | Wave 0 | Suporte R06, R08 | *(nenhuma — folha)* | Gateway simulado padrão (sem chave real), validação de cartão de 16 dígitos, decisão determinística por final do cartão e atrasos assíncronos de 2–5s e 30–40s. |
| **F5** | Check-in | Wave 2 | R10 | **F3** (ingresso) | Validação e registro de check-in na página de gestão com as 5 mensagens literais em ordem estrita e atualização de `checkedIn = true`. |
| **F6** | Cancelamento | Wave 2 | R11 | **F1** (evento), **F3** (ingresso) | Ação irreversível de cancelamento de evento publicado, remoção imediata da vitrine/API, bloqueio de edição/republicação/venda, transição em até 10s (`confirmed → refunded`, `pending → cancelled`) e blindagem contra respostas tardias do gateway. |
| **F7** | Painel | Wave 2 | R12 | **F1** (evento), **F3** (ingressos) | Cálculo e exibição na página de gestão dos 6 indicadores consolidados (vitrine + API), com receita baseada no snapshot de preço de compras confirmadas. |
| **F8** | API de Parceiros | Wave 2 | Contrato fixo (R02, R05–R09, R11) | **F1** (evento), **F3** (compra) | Contrato HTTP fixo autenticado por `X-Api-Key` com as 3 rotas (`/api/partner/events`, `/api/partner/events/{eventId}/purchases`, `/api/partner/tickets/{ticketId}`) e ordem exata de códigos de erro. |

### 3.2 Notas Arquiteturais de Fronteira (Handoff entre Waves)

Para impedir que features da mesma wave se bloqueiem ou quebrem na integração:

1. **Papel transversal de F2 (Contas e Acesso):** `F2` é uma folha na Wave 0 (sem dependências estruturais) que provê o contrato de sessão/identidade (`userId`, `role`: `visitor | participant | organizer`) e o mecanismo de proteção de rotas da área de organizador (`requireOrganizer` + checagem de propriedade `event.organizerId === session.userId`). `F1` já persiste `organizerId` na entidade evento e aplica a guarda de `F2` na integração da página de gestão; `F3` associa compras da vitrine ao `participantId` da sessão provido por `F2` (enquanto compras via `F8` gravam `participantId = null`).
2. **Controle de vagas ocupadas entre F1 e F3 (`R03`, `R05`):** Como `F1` está na Wave 0 e `F3` na Wave 1, `F1` mantém no modelo de evento o contrato de vagas ocupadas (ex.: contador `occupiedSeats`, inicializado em `0`, ou abstração equivalente que retorna `0` antes de `F3`) e valida `capacity >= occupiedSeats` na edição. Na Wave 1, `F3` consome esse contrato e mantém as vagas ocupadas estritamente sincronizadas com os ingressos `pending + confirmed` de forma atômica.
3. **Contexto do evento no ingresso entre F3 e F5 (`R10`):** Como `F5` depende de `F3` (e `F3` já depende de `F1`), `F3` provê a consulta de ingresso/verificação de check-in carregando tanto os atributos do ingresso (`ticketId`, `code`, `eventId`, `status`, `checkedIn`) quanto o estado de cancelamento do evento associado, permitindo que `F5` avalie integralmente as 5 regras de `R10` sem criar dependência direta adicional fora do grafo.
4. **Preço em centavos (`priceCents`) e snapshot na compra (`R03`, `R12`):** `F1` armazena o preço do evento em inteiros de centavos (`priceCents > 0`, exibido em reais na interface, ex.: `R$ 100,00`), e `F3` grava um snapshot imutável de `priceCents` em cada ingresso no instante da compra. Assim, `F7` calcula a receita sem erro de ponto flutuante e sem ser afetada por alterações de preço posteriores.

---

## 4. Grafo de Dependências e Waves de Entrega

### 4.1 Grafo de Dependências

As dependências diretas entre features são exatamente **9 arestas (`D1` a `D9`)**, formando um DAG (grafo acíclico dirigido):

```mermaid
flowchart LR
    subgraph W0["Wave 0 (Folhas)"]
        F1["F1 Eventos"]
        F2["F2 Contas e Acesso"]
        F4["F4 Gateway de Pagamento"]
    end

    subgraph W1["Wave 1 (Núcleo Transacional)"]
        F3["F3 Compras e Vagas"]
    end

    subgraph W2["Wave 2 (Operação e API — Paralela)"]
        F5["F5 Check-in"]
        F6["F6 Cancelamento"]
        F7["F7 Painel"]
        F8["F8 API de Parceiros"]
    end

    F1 -->|"D1: evento"| F3
    F4 -->|"D2: gateway"| F3
    F3 -->|"D3: ingresso"| F5
    F1 -->|"D4: evento"| F6
    F3 -->|"D5: ingresso"| F6
    F1 -->|"D6: evento"| F7
    F3 -->|"D7: ingressos"| F7
    F1 -->|"D8: evento"| F8
    F3 -->|"D9: compra"| F8

    F2 -.->|"transversal (identidade e guarda R13)"| F1
    F2 -.->|"transversal (sessão participante)"| F3
```

### 4.2 Tabela Formal das Dependências (`D1`–`D9`)

| ID | Origem → Destino | Artefato / Capacidade trafegada na fronteira |
|---|---|---|
| **D1** | `F1 → F3` | Dados e ciclo de vida do evento (`id`, `status`, `capacity`, `priceCents`, `occupiedSeats`) para validar elegibilidade de venda (`R02`), controlar lotação (`R03`, `R05`, `R07`) e capturar snapshot de preço (`R03`). |
| **D2** | `F4 → F3` | Submissão assíncrona de pagamento por cartão de 16 dígitos e resolução determinística (`approved`/`declined`) com latência simulada de 2–5s ou 30–40s (`R06`, `R08`). |
| **D3** | `F3 → F5` | Consulta de ingresso por código/evento (`ticketId`, `code`, `eventId`, `status`, `checkedIn` e indicador de cancelamento do evento) e mutação atômica de `checkedIn = true` (`R09`, `R10`). |
| **D4** | `F1 → F6` | Evento publicado, sua página de gestão (`R04`) e transição irreversível `published → cancelled` bloqueando vitrine, edição e republicação (`R02`, `R11`). |
| **D5** | `F3 → F6` | Ingressos `confirmed` e `pending` do evento, transição em lote (`confirmed → refunded`, `pending → cancelled`), zeramento de vagas disponíveis (`R05`) e guarda contra resposta tardia do gateway (`R11`). |
| **D6** | `F1 → F7` | Entidade evento (`capacity`, `status`) e página de gestão (`R04`) que hospeda o painel e aplica vagas disponíveis = 0 quando cancelado (`R05`, `R12`). |
| **D7** | `F3 → F7` | Conjunto consolidado de ingressos do evento (vitrine + API) com `status`, `checkedIn` e `priceCents` da compra para cálculo dos 6 indicadores (`R03`, `R05`, `R12`). |
| **D8** | `F1 → F8` | Listagem de eventos publicados e não cancelados (`id`, `name`, `startsAt`, `priceCents`) e validação de disponibilidade de evento para compra (`404 event_not_available`, `R02`, `R11`). |
| **D9** | `F3 → F8` | Cálculo de `availableSeats` (`R05`), serviço transacional de compra de 1 ingresso com controle de concorrência (`202 pending` / `409 sold_out`, `R06`, `R07`) e consulta de ingresso por `ticketId` de qualquer canal (`200` / `404 ticket_not_found`, `R08`, `R09`). |

### 4.3 Waves de Entrega

| Wave | Features | Quantidade | Papel na entrega e estratégia |
|---|---|---|---|
| **Wave 0** | `F1`, `F2`, `F4` | **3 features** | Fundação sem dependências entre si (folhas). Estabelece entidade de eventos, identidade/acesso e gateway simulado. |
| **Wave 1** | `F3` | **1 feature** | Núcleo transacional de compras, controle de concorrência (`R07`), resolução assíncrona do gateway e "Meus ingressos". Só inicia após a integração da Wave 0 na `main`. |
| **Wave 2** | `F5`, `F6`, `F7`, `F8` | **4 features** | **Wave entregue em paralelo:** cada feature implementada simultaneamente em branch/worktree separado a partir da `main` pós-Wave 1 e integrada por PRs próprios (com histórico de commits intercalados no tempo, provando execução concorrente real). |

> **Regra de ouro do handoff:** nenhuma feature da Wave *N+1* pode redefinir unilateralmente um contrato provido pela Wave *N*. Qualquer ajuste necessário em um contrato já entregue exige atualização explícita da spec/contrato correspondente e revalidação de regressão.

---

## 5. Especificação e Critérios de Aceite por Feature

### F1 — Eventos

- **ID:** `F1` | **Wave:** 0 | **Regras:** `R01`, `R02`, `R03`, `R04`
- **Objetivo:** Gerenciar o ciclo de vida completo dos eventos do organizador (criação como rascunho, edição, publicação, estado de cancelamento), a listagem pública base (vitrine) e a página de gestão com URL própria de cada evento.

#### Provê
- Entidade **Evento** persistida com: `id` (string), `organizerId`, `name`, `startsAt` (data/hora de início), `location` (local), `capacity` (inteiro ≥ 1), `priceCents` (inteiro > 0), `status` (`draft` | `published` | `cancelled`) e controle de vagas ocupadas (`occupiedSeats`, inicialmente `0`).
- Operações de criação (sempre em `draft`), edição (com validação de campos, data futura e `capacity >= occupiedSeats`) e publicação (`draft → published`).
- Operação/contrato de consulta de eventos elegíveis à venda (`status === 'published'`, isto é, publicados e não cancelados) para a vitrine, `F3` e `F8`.
- **Página de gestão do evento** com endereço (URL) próprio por evento (`R04`), servindo de ponto de entrada para edição, publicação e, na Wave 2, cancelamento (`F6`), check-in (`F5`) e painel (`F7`).
- Mecanismo de transição do estado do evento para `cancelled` consumível por `F6`, com bloqueio automático de edição, republicação e exibição na vitrine.

#### Consome
- Nenhuma dependência estrutural de outras features *(folha da Wave 0)*.
- *(Integração transversal com `F2`: usa `organizerId` e guarda de acesso na área de organizador conforme `R13`.)*

#### Critérios de Aceite — F1

- **`F1-CA01` [R01]:** Ao criar um evento com nome, data e hora de início no futuro, local, lotação inteira ≥ 1 e preço em reais > 0, o evento é salvo com sucesso e seus dados são preservados corretamente.
- **`F1-CA02` [R01]:** Ao tentar criar ou editar um evento com data/hora de início no passado (ex.: ontem), lotação menor que 1 ou não inteira, preço menor ou igual a zero, ou campo obrigatório vazio, a operação é rejeitada com mensagem de validação e o evento não é criado nem alterado.
- **`F1-CA03` [R02]:** Todo evento recém-criado nasce no estado **rascunho** (`draft`), não aparece na vitrine pública (para visitantes ou participantes) e não aceita compras.
- **`F1-CA04` [R02]:** Ao publicar um evento em rascunho na página de gestão, seu estado muda para **publicado** (`published`) e ele passa imediatamente a aparecer na vitrine pública.
- **`F1-CA05` [R03]:** Na edição de um evento, tentar reduzir a lotação para um valor menor que as vagas ocupadas atuais é rejeitado; manter igual ou aumentar a lotação é aceito e salvo.
- **`F1-CA06` [R03]:** Na edição de um evento não cancelado, alterar o preço para outro valor > 0 é aceito e passa a vigorar exclusivamente para compras realizadas após a alteração (sem alterar o valor pago em compras anteriores).
- **`F1-CA07` [R04]:** Cada evento possui uma página de gestão acessível por URL própria contendo seu identificador, a partir da qual o organizador dono consegue visualizar os dados do evento, editar, publicar e acessar as seções de cancelamento, check-in e painel.

---

### F2 — Contas e Acesso

- **ID:** `F2` | **Wave:** 0 | **Regras:** `R13`
- **Objetivo:** Gerenciar identidades (visitante, participante e organizador), cadastro/autenticação de participantes, contas de organizador via seed e controle de acesso com isolamento total entre organizadores.

#### Provê
- Entidade **Usuário** com papéis distintos (`participant`, `organizer`) e autenticação por e-mail e senha com sessão persistida (login e logout).
- Fluxo público de **cadastro de participante** (nome, e-mail único e senha) pela interface web; ausência intencional de fluxo de cadastro de organizador pela interface.
- **Seed idempotente** criando no mínimo: Organizador A, Organizador B e 1 Participante (além da chave de parceiro documentada no README), podendo ser executada repetidamente sem erro ou duplicação.
- Middlewares/guardas de autorização para diferenciar visitante, participante autenticado e organizador autenticado, além de verificação de propriedade de evento (`organizerId`) para bloquear acesso e mutações de terceiros (`R13`).

#### Consome
- Nenhuma dependência estrutural de outras features *(folha da Wave 0)*.

#### Critérios de Aceite — F2

- **`F2-CA01` [R13]:** A seed cria ao menos dois organizadores (Organizador A e Organizador B) e um participante com credenciais documentadas no README; executar a seed novamente (ou derrubar e subir o ambiente de novo) funciona sem erros e preserva o acesso dessas contas.
- **`F2-CA02` [R13]:** Um visitante consegue criar uma nova conta de participante pela interface (informando nome, e-mail e senha), entrar (login), navegar autenticado e sair (logout); não existe opção nem rota pública para criar conta de organizador pelo produto.
- **`F2-CA03` [R13]:** Visitante (deslogado) consegue visualizar a vitrine pública de eventos, mas é bloqueado ao tentar acessar a área de organizador (lista de eventos do organizador ou URL direta de gestão de qualquer evento), sem exposição de dados do evento.
- **`F2-CA04` [R13]:** Participante autenticado é bloqueado ao tentar acessar a área de organizador (lista de eventos do organizador ou URL direta da página de gestão de qualquer evento), sem exposição de nome, números ou ingressos do evento.
- **`F2-CA05` [R13]:** Na área de organizador, o Organizador B visualiza exclusivamente seus próprios eventos na listagem — nenhum evento do Organizador A aparece — e, ao acessar diretamente a URL da página de gestão de um evento do Organizador A (ou enviar requisições de edição, publicação, cancelamento ou check-in para ele), o acesso é negado sem exibir nome, números ou ingressos do evento.

---

### F3 — Compras e Vagas

- **ID:** `F3` | **Wave:** 1 | **Regras:** `R05`, `R06`, `R07`, `R08`, `R09`
- **Objetivo:** Implementar o núcleo transacional de compra de 1 ingresso (pela vitrine ou pelo serviço consumido pela API), o controle atômico de vagas sob concorrência, a geração do código único, a reconciliação assíncrona das respostas do gateway e a página **"Meus ingressos"** do participante.

#### Provê
- Entidade **Ingresso (`Ticket`)** persistida com: `id` (`ticketId`, string), `eventId`, `participantId` (nullable — preenchido na vitrine, `null` na API), `buyerEmail` (opcional/canal API), `code` (código único global), `status` (`pending` | `confirmed` | `declined` | `cancelled` | `refunded`), `priceCents` (snapshot imutável do preço vigente do evento no momento da compra), `checkedIn` (boolean, inicial `false`), `channel` (`web` | `partner_api`) e metadados de resolução assíncrona.
- Serviço transacional de **compra de 1 ingresso** com:
  - validação de cartão (via `F4`) antes de criar o ingresso;
  - verificação de evento publicado e não cancelado (via `F1`);
  - reserva atômica de vaga que garante `occupiedSeats <= capacity` mesmo sob requisições simultâneas (`R07`);
  - resposta imediata com ingresso em `pending` e vaga já ocupada (`R06`);
  - erro explícito de esgotamento (`sold_out`) quando não há vaga disponível (`R07`).
- Função canônica de cálculo de **vagas ocupadas e disponíveis** conforme `R05` (`occupied = count(pending) + count(confirmed)`; `available = status == 'cancelled' ? 0 : capacity - occupied`), mantendo sincronia com a validação de lotação de `F1` (`R03`).
- Mecanismo de **resolução de pagamento** que transiciona atomicamente `pending → confirmed` (aprovação) ou `pending → declined` com liberação de vaga (recusa), **somente** se o ingresso ainda estiver em `pending` (garantindo a guarda que `F6` usa para ignorar respostas tardias).
- Consultas de ingressos por `ticketId` (qualquer canal, para `F8`), por `code` + `eventId` com estado de cancelamento do evento (para `F5`), em lote por `eventId` (para `F6` e `F7`), e mutação de `checkedIn = true` (para `F5`).
- Interface de compra na vitrine (com exibição literal de `Ingressos esgotados` quando sem vaga) e página **"Meus ingressos"** para o participante autenticado (`R09`).

#### Consome
- **F1 (Eventos):** dados do evento (`id`, `status`, `capacity`, `priceCents`, `occupiedSeats`) para checar disponibilidade à venda (`R02`), controlar lotação (`R05`, `R07`) e capturar o snapshot de `priceCents` (`R03`).
- **F4 (Gateway de Pagamento):** validação do cartão de 16 dígitos e autorização assíncrona com resposta determinística e atrasos de 2–5s / 30–40s (`R06`, `R08`).
- *(Integração transversal com `F2`: utiliza a sessão do participante autenticado nas compras pela vitrine e na filtragem de "Meus ingressos".)*

#### Critérios de Aceite — F3

- **`F3-CA01` [R05, R06]:** Uma compra (sempre de exatamente 1 ingresso) sobre um evento publicado com vaga disponível nasce com status `pendente` (`pending`), incrementa imediatamente as vagas ocupadas em 1 (reduzindo as vagas disponíveis em 1) e responde sem aguardar a decisão do gateway.
- **`F3-CA02` [R06]:** Uma tentativa de compra com cartão inválido (diferente de 16 dígitos numéricos) é rejeitada antes de criar qualquer ingresso e sem alterar as vagas ocupadas.
- **`F3-CA03` [R02, R06]:** Tentativas de compra para evento inexistente, em rascunho ou cancelado são recusadas sem criar ingresso nem alterar vagas.
- **`F3-CA04` [R05, R08]:** Quando o gateway aprova (ex.: cartão final `0001` em 2–5s), o ingresso transiciona de `pendente` para `confirmado` (`confirmed`) e continua ocupando a vaga; quando o gateway recusa (ex.: cartão final `0002` ou `0004`), o ingresso transiciona de `pendente` para `recusado` (`declined`) e a vaga é liberada (`vagas disponíveis` aumenta em 1).
- **`F3-CA05` [R07]:** Quando um evento publicado tem 0 vagas disponíveis (inclusive quando todas as vagas estão ocupadas por ingressos `pendentes`), novas tentativas de compra são recusadas: a vitrine exibe literalmente `Ingressos esgotados` (no lugar da ação de compra ou como resposta à tentativa) e o serviço retorna erro `sold_out`.
- **`F3-CA06` [R07]:** Sob compras simultâneas (ex.: 30 requisições paralelas para um evento novo de lotação 5, repetido em múltiplas rodadas com eventos distintos), exatamente 5 compras são aceitas (`pending`) e exatamente 25 são recusadas por falta de vaga (`sold_out`); as vagas ocupadas nunca excedem a lotação.
- **`F3-CA07` [R09]:** Todo ingresso criado recebe um código único (não repetido entre ingressos). Na página **"Meus ingressos"**, o participante autenticado visualiza somente os ingressos que comprou, exibindo para cada um: nome do evento, status em português (`pendente`, `confirmado`, `recusado`, `cancelado` ou `estornado`) e o código único; ao recarregar a página após a resposta do gateway, o novo status é exibido.
- **`F3-CA08` [R03]:** Cada ingresso armazena o preço vigente do evento no momento exato da sua compra; uma alteração posterior de preço no evento não modifica o valor registrado nos ingressos já comprados.

---

### F4 — Gateway de Pagamento

- **ID:** `F4` | **Wave:** 0 | **Regras:** Suporte a `R06` e `R08`
- **Objetivo:** Fornecer o gateway de pagamento simulado no modo padrão do produto (sem credenciais ou serviços externos), com validação de formato de cartão e resposta assíncrona determinística conforme o final do número do cartão.

#### Provê
- Função de **validação de cartão**: aceita exclusivamente strings numéricas com exatos **16 dígitos** (ex.: `4000000000000001`); qualquer outro valor é rejeitado antes de criar o ingresso ou acionar o gateway.
- Contrato de **autorização assíncrona de pagamento** que recebe solicitação de cobrança (referência do ingresso + número do cartão válido), retorna imediatamente sem bloquear a chamada (`R06`) e disponibiliza o resultado (`approved` ou `declined`) somente após o atraso simulado correspondente (`R08`):

| Final do cartão (4 últimos dígitos) | Decisão | Atraso no modo padrão |
|---|---|---|
| `0001` | `approved` (aprovado) | 2 a 5 segundos |
| `0002` | `declined` (recusado) | 2 a 5 segundos |
| `0003` | `approved` (aprovado) | 30 a 40 segundos |
| `0004` | `declined` (recusado) | 30 a 40 segundos |
| Qualquer outro final (16 dígitos válidos) | `declined` (recusado) | 2 a 5 segundos |

- Modo padrão ativo sem nenhuma variável ou chave de pagamento externa; suporte opcional a override de latência apenas para suítes de testes automatizados (nunca alterando o comportamento padrão do produto).

#### Consome
- Nenhuma dependência estrutural de outras features *(folha da Wave 0)*.

#### Critérios de Aceite — F4

- **`F4-CA01` [R06]:** Números de cartão com menos ou mais de 16 dígitos, vazios ou contendo caracteres não numéricos (ex.: `"123"`, `"4000-0000-0000-0001"`, `"abcd000000000001"`) são rejeitados na validação antes de iniciar qualquer cobrança.
- **`F4-CA02` [R06, R08]:** No modo padrão (sem chaves externas), uma cobrança com cartão válido retorna imediatamente sem aguardar a decisão do gateway e resolve de forma assíncrona: final `0001` → `approved` entre 2 e 5 segundos; final `0002` → `declined` entre 2 e 5 segundos; qualquer outro final válido (ex.: `9999`) → `declined` entre 2 e 5 segundos.
- **`F4-CA03` [R06, R08]:** No modo padrão, cartões lentos respeitam os atrasos especificados: final `0003` → `approved` entre 30 e 40 segundos; final `0004` → `declined` entre 30 e 40 segundos (permanecendo sem decisão antes de decorridos os 30 segundos).
- **`F4-CA04` [R06, R08]:** O agendamento/estado de resolução assíncrona do gateway funciona de forma determinística e resiliente (não perde decisões pendentes nem depende de chamadas externas de rede).

---

### F5 — Check-in

- **ID:** `F5` | **Wave:** 2 | **Regras:** `R10`
- **Objetivo:** Permitir ao organizador validar ingressos por código na página de gestão do evento, aplicando estritamente as 5 situações de `R10` em ordem exata e marcando o ingresso como utilizado quando liberado.

#### Provê
- Seção/fluxo de **check-in** integrada à página de gestão do evento (`R04`) com formulário de entrada de código (ou substituição direta pela mensagem `Evento cancelado` quando o evento está cancelado).
- Regra de avaliação determinística de check-in obedecendo à **ordem exata** abaixo (a primeira condição verdadeira vence):

| Ordem | Condição | Mensagem exibida (literal) | Efeito no ingresso |
|---|---|---|---|
| **1** | O código não existe ou pertence a outro evento | `Ingresso inválido para este evento` | Nenhum |
| **2** | O evento está cancelado | `Evento cancelado` | Nenhum |
| **3** | O ingresso não está `confirmed` (`pending`, `declined`, `cancelled` ou `refunded`) | `Ingresso não confirmado` | Nenhum |
| **4** | O ingresso já passou pelo check-in (`checkedIn === true`) | `Ingresso já utilizado` | Nenhum |
| **5** | Nenhuma das anteriores (código do evento, evento ativo, `confirmed` e `checkedIn === false`) | `Entrada liberada` | Marca `checkedIn = true` (mantém status `confirmed`) |

- Em evento cancelado, a interface pode exibir `Evento cancelado` no lugar do campo de check-in; caso o campo permaneça disponível, aplica-se rigorosamente a ordem 1 → 5 acima.

#### Consome
- **F3 (Compras e Vagas):** consulta do ingresso por código (com `eventId`, `status`, `checkedIn` e indicador de cancelamento do evento vinculado) e operação atômica para registrar `checkedIn = true` sem alterar o `status` do ingresso.

#### Critérios de Aceite — F5

- **`F5-CA01` [R10]:** Ao informar um código inexistente (ex.: `ZZZZZZZZ`) ou um código válido pertencente a outro evento no check-in do evento E1, o sistema exibe exatamente `Ingresso inválido para este evento` e não altera nenhum ingresso.
- **`F5-CA02` [R10]:** Em um evento cancelado, o check-in exibe exatamente `Evento cancelado` (seja substituindo o campo de check-in na página de gestão ou ao submeter um código de ingresso desse evento), nunca liberando entrada nem exibindo `Ingresso não confirmado` para um ingresso estornado/cancelado desse evento.
- **`F5-CA03` [R10]:** Em evento não cancelado, ao informar o código de um ingresso deste evento cujo status não seja `confirmed` (por exemplo `pending` ou `declined`), o sistema exibe exatamente `Ingresso não confirmado` e mantém `checkedIn = false`.
- **`F5-CA04` [R10]:** Em evento não cancelado, ao informar pela primeira vez o código de um ingresso `confirmed` deste evento (seja comprado na vitrine ou pela API), o sistema exibe exatamente `Entrada liberada`, marca `checkedIn = true` e mantém o status do ingresso como `confirmed`.
- **`F5-CA05` [R10]:** Ao informar novamente o código de um ingresso que já teve entrada liberada (`checkedIn = true`), o sistema exibe exatamente `Ingresso já utilizado` e não incrementa novamente a contagem de check-ins.
- **`F5-CA06` [R10]:** A precedência entre as 5 condições segue estritamente a ordem 1 → 2 → 3 → 4 → 5 (em particular: regra 1 precede regra 2 quando o campo estiver disponível; regra 2 precede regra 3 e 4; regra 3 precede regra 4).

---

### F6 — Cancelamento

- **ID:** `F6` | **Wave:** 2 | **Regras:** `R11` (com efeitos sobre `R02`, `R05`)
- **Objetivo:** Permitir ao organizador cancelar de forma irreversível um evento publicado, removendo-o da venda, bloqueando alterações futuras, transicionando ingressos confirmados e pendentes em até 10 segundos e impedindo que respostas tardias do gateway revertam o estado.

#### Provê
- Ação de **cancelamento de evento** disponível na página de gestão (`R04`) exclusivamente para eventos no estado `published` (e para o organizador dono, conforme `R13`).
- Execução irreversível do cancelamento garantindo:
  - transição imediata do evento para `cancelled`;
  - remoção imediata do evento da vitrine pública e da listagem da API (`R02`, `R11`);
  - recusa imediata de novas compras (vitrine e API `404 event_not_available`);
  - bloqueio permanente de edição e de republicação do evento na UI e no backend;
  - vagas disponíveis imediatamente iguais a `0` (`R05`);
  - transição em até **10 segundos** de todos os ingressos `confirmed → refunded` (`estornado`) e todos os ingressos `pending → cancelled` (`cancelado`), preservando ingressos já `declined` como `declined`;
  - imunidade a respostas tardias do gateway: qualquer aprovação ou recusa que chegue após o cancelamento (ex.: cartões finais `0003` e `0004` em 30–40s) não altera o status de nenhum ingresso nem as vagas do evento.

#### Consome
- **F1 (Eventos):** entidade evento no estado `published`, página de gestão do evento e transição de estado para `cancelled` com bloqueio de edição/republicação/vitrine.
- **F3 (Compras e Vagas):** acesso e atualização em lote dos ingressos do evento (`confirmed → refunded`, `pending → cancelled`), atualização do cálculo de vagas disponíveis (`0` em evento cancelado) e guarda de transição condicionada a `status = 'pending'` na resolução do gateway.

#### Critérios de Aceite — F6

- **`F6-CA01` [R11]:** O organizador consegue cancelar um evento `published` pela sua página de gestão; o cancelamento é irreversível — após cancelado, o evento não pode ser editado nem republicado (nem pela interface nem por requisição direta ao backend).
- **`F6-CA02` [R02, R11]:** Imediatamente após o cancelamento, o evento deixa de aparecer na vitrine pública e na listagem da API de parceiros, e qualquer tentativa de compra é recusada (na API, `404` com `{"error":"event_not_available"}`).
- **`F6-CA03` [R05, R11]:** Após o cancelamento, as vagas disponíveis do evento passam a ser `0` e, em até **10 segundos**, todos os ingressos `confirmed` (de ambos os canais, vitrine e API) passam para `estornado` (`refunded`) e todos os ingressos `pending` passam para `cancelado` (`cancelled`), enquanto ingressos já `declined` permanecem `declined`.
- **`F6-CA04` [R11]:** Se existir ingresso `pending` de cartão lento (ex.: final `0003` ou `0004`, com atraso de 30–40s) quando o evento for cancelado, o ingresso passa para `cancelled` em até 10 segundos e **permanece `cancelled`** mesmo após decorridos 45+ segundos (depois que o gateway devolve aprovação ou recusa tardia).

---

### F7 — Painel

- **ID:** `F7` | **Wave:** 2 | **Regras:** `R12` (com `R03`, `R05`)
- **Objetivo:** Exibir na página de gestão do evento os 6 indicadores consolidados de vendas, ocupação, check-in, receita e estornos considerando igualmente vendas da vitrine e da API de parceiros.

#### Provê
- Serviço de agregação e componente visual de **Painel do Evento** embutido na página de gestão (`R04`), calculando em tempo de consulta (ao carregar/recarregar a página) os **6 indicadores exatos**:

| Indicador | Definição exata (`R12`) |
|---|---|
| **Confirmados** | Quantidade de ingressos com status `confirmed`, **inclusive** os que já passaram pelo check-in. |
| **Pendentes** | Quantidade de ingressos com status `pending`. |
| **Check-ins** | Quantidade de ingressos `confirmed` que possuem `checkedIn === true`. |
| **Vagas disponíveis** | Conforme `R05`: `capacity - (pendentes + confirmados)`; em evento cancelado, exatamente `0`. |
| **Receita** | Soma do preço vigente no momento de cada compra (`priceCents` snapshot) apenas dos ingressos `confirmed`, exibida em reais (ex.: `R$ 350,00`). |
| **Estornados** | Quantidade de ingressos com status `refunded`. |

#### Consome
- **F1 (Eventos):** dados do evento (`capacity`, `status`) e página de gestão (`R04`) onde o painel é renderizado.
- **F3 (Compras e Vagas):** ingressos do evento de ambos os canais (vitrine e API), com `status`, `checkedIn` e snapshot de `priceCents` de cada compra.

#### Critérios de Aceite — F7

- **`F7-CA01` [R12]:** A página de gestão de cada evento exibe claramente todos os 6 indicadores: **Confirmados**, **Pendentes**, **Check-ins**, **Vagas disponíveis**, **Receita** e **Estornados**, contabilizando compras tanto da vitrine quanto da API de parceiros.
- **`F7-CA02` [R05, R12]:** Os indicadores refletem com exatidão cada mudança de estado dos ingressos ao recarregar a página: compra nova incrementa `Pendentes` e reduz `Vagas disponíveis`; aprovação move de `Pendentes` para `Confirmados` e soma à `Receita`; recusa reduz `Pendentes` e libera `Vagas disponíveis`; check-in incrementa `Check-ins` sem reduzir `Confirmados`.
- **`F7-CA03` [R03, R12]:** Quando um evento tem compras confirmadas feitas antes e depois de uma mudança de preço (ex.: 2 compras confirmadas a R$ 100,00 + 1 compra confirmada a R$ 150,00), a **Receita** exibe exatamente a soma dos preços vigentes no momento de cada compra (`R$ 350,00`).
- **`F7-CA04` [R05, R11, R12]:** Ingressos `pending`, `declined`, `cancelled` e `refunded` nunca são somados na **Receita**. Em evento cancelado que tinha 1 ingresso confirmado e 1 pendente, após a transição de cancelamento o painel exibe: `Confirmados: 0`, `Pendentes: 0`, `Check-ins: 0`, `Vagas disponíveis: 0`, `Receita: R$ 0,00` e `Estornados: 1`.

---

### F8 — API de Parceiros

- **ID:** `F8` | **Wave:** 2 | **Regras:** Contrato fixo (expondo `R02`, `R05`, `R06`, `R07`, `R08`, `R09`, `R11`)
- **Objetivo:** Expor o contrato HTTP/JSON fixo utilizado por parceiros externos (e pelo fluxo automatizado do avaliador) para listar eventos à venda, comprar 1 ingresso e consultar o estado de qualquer ingresso.

#### Provê
- Autenticação obrigatória por header **`X-Api-Key`** (chave configurada na seed/ambiente e documentada no README) em todas as 3 rotas: ausente ou inválida retorna HTTP **`401`** com `{"error":"unauthorized"}`.
- **Rota 1 — Listagem de eventos à venda:** `GET /api/partner/events`
  - Retorna HTTP **`200`** com array JSON contendo apenas eventos `published` (não rascunho, não cancelado), no formato:
    ```json
    [
      {
        "id": "evt_8f2k",
        "name": "Jazz no Porão",
        "startsAt": "2026-12-05T21:00:00-03:00",
        "priceCents": 10000,
        "availableSeats": 2
      }
    ]
    ```
- **Rota 2 — Compra de 1 ingresso:** `POST /api/partner/events/{eventId}/purchases`
  - Request JSON: `{"buyerEmail": "ana@example.com", "cardNumber": "4000000000000001"}`
  - Sucesso imediato (sem aguardar gateway): HTTP **`202`** com `{"ticketId": "...", "code": "...", "status": "pending"}`.
  - Ordem obrigatória de validação de erros (após `401 unauthorized` de `X-Api-Key`):
    1. Corpo inválido (campo faltando, `buyerEmail` mal formado ou `cardNumber` sem exatos 16 dígitos numéricos) → HTTP **`422`** com `{"error":"invalid_request"}`.
    2. Evento inexistente, em rascunho ou cancelado → HTTP **`404`** com `{"error":"event_not_available"}`.
    3. Sem vaga disponível → HTTP **`409`** com `{"error":"sold_out"}`.
- **Rota 3 — Consulta de ingresso (qualquer canal):** `GET /api/partner/tickets/{ticketId}`
  - Sucesso: HTTP **`200`** com `{"ticketId": "...", "code": "...", "eventId": "...", "status": "...", "checkedIn": false}` para ingressos comprados pela API **ou** pela vitrine.
  - Ingresso inexistente → HTTP **`404`** com `{"error":"ticket_not_found"}`.

#### Consome
- **F1 (Eventos):** consulta de eventos publicados e não cancelados (`id`, `name`, `startsAt`, `priceCents`, `status`) para `GET /api/partner/events` e verificação de disponibilidade em `POST /api/partner/events/{eventId}/purchases`.
- **F3 (Compras e Vagas):** cálculo de `availableSeats` (`R05`), serviço transacional de compra de 1 ingresso (sem vínculo a conta de participante, com controle de concorrência `sold_out` e retorno imediato `pending`) e consulta de ingresso por `ticketId` abrangendo ambos os canais.

#### Critérios de Aceite — F8

- **`F8-CA01` [Contrato fixo]:** Nas três rotas (`/api/partner/events`, `/api/partner/events/{eventId}/purchases`, `/api/partner/tickets/{ticketId}`), requisições sem o header `X-Api-Key` ou com chave inválida respondem HTTP `401` com corpo exato `{"error":"unauthorized"}`.
- **`F8-CA02` [R02, R05]:** `GET /api/partner/events` autenticado responde HTTP `200` com array JSON contendo somente eventos publicados e não cancelados, cada item trazendo os campos `id` (string), `name`, `startsAt`, `priceCents` (inteiro em centavos) e `availableSeats` igual às vagas disponíveis de `R05`.
- **`F8-CA03` [R06, R09]:** `POST /api/partner/events/{eventId}/purchases` válido para evento publicado com vaga responde imediatamente HTTP `202` com `ticketId`, `code` (único) e `"status":"pending"`, sem aguardar o gateway e sem vincular o ingresso a nenhuma conta de participante.
- **`F8-CA04` [R02, R06, R07, R11]:** Em `POST /api/partner/events/{eventId}/purchases`, após validar `X-Api-Key`, os erros são verificados e respondidos nesta ordem exata: (1) corpo inválido / e-mail mal formado / cartão sem 16 dígitos → `422` `{"error":"invalid_request"}`; (2) evento inexistente, em rascunho ou cancelado → `404` `{"error":"event_not_available"}`; (3) falta de vaga → `409` `{"error":"sold_out"}`.
- **`F8-CA05` [R07]:** Em duas rodadas independentes, cada uma em um evento publicado novo com lotação 5, disparar 30 requisições simultâneas para `POST /api/partner/events/{eventId}/purchases` resulta em exatamente **5 respostas `202`** e **25 respostas `409`** (`sold_out`).
- **`F8-CA06` [R08, R09, R10]:** `GET /api/partner/tickets/{ticketId}` responde HTTP `200` com `ticketId`, `code`, `eventId`, `status` (em inglês: `pending`, `confirmed`, `declined`, `cancelled`, `refunded`) e `checkedIn` (booleano) tanto para ingressos comprados pela API quanto pela vitrine; para `ticketId` inexistente, responde HTTP `404` com `{"error":"ticket_not_found"}`.

---

## 6. Critérios de Aceite Cross-Feature (Integração entre Features)

Esta seção comprova que o que cada feature **provê** chega e funciona corretamente na feature que **consome**. Cada uma das **9 dependências do grafo (`D1`–`D9`)** possui pelo menos um critério explícito, complementado pelos fluxos transversais (`F2`) e cadeias multi-feature críticas do brief.

> **Alocação nos contratos:** cada critério `CF-xx` abaixo indica o **Contrato responsável** onde deverá ser mapeado e verificado por um avaliador independente.

### 6.1 Cobertura Obrigatória das 9 Dependências do Grafo (`D1`–`D9`)

| ID | Dependência | Regras | Critério de Aceite Cross-Feature | Contrato responsável |
|---|---|---|---|---|
| **CF-01** | `D1: F1 → F3` | `R02`, `R06` | Um evento criado em `F1` no estado `draft` não pode ser comprado em `F3`; assim que é publicado em `F1`, `F3` passa a aceitá-lo para compra na vitrine usando sua `capacity` e `priceCents`. | `F3` |
| **CF-02** | `D1: F1 → F3` | `R03`, `R05` | Após `F3` criar ingressos `pending` ou `confirmed` ocupando *N* vagas de um evento de `F1`, tentar editar a lotação do evento em `F1` para menos que *N* é rejeitado, enquanto aumentar a lotação é aceito e passa a disponibilizar novas vagas para compra em `F3`. | `F3` |
| **CF-03** | `D2: F4 → F3` | `R06`, `R08`, `R09` | Uma compra iniciada em `F3` nasce `pending` sem bloquear a resposta; com cartão final `0001` via `F4`, o ingresso passa a `confirmed` em até 5s e aparece como `confirmado` em "Meus ingressos"; com cartão final `0004` via `F4`, permanece `pending` (ocupando vaga) durante os primeiros 30s e, após 45s, passa a `declined` liberando a vaga em `F3`. | `F3` |
| **CF-04** | `D3: F3 → F5` | `R09`, `R10` | O código único de um ingresso gerado por `F3` é reconhecido por `F5` na página de gestão: enquanto `pending` ou `declined` produz `Ingresso não confirmado`; após confirmado por `F3`, a 1ª leitura em `F5` produz `Entrada liberada` (marcando `checkedIn = true` no registro de `F3`) e a 2ª leitura produz `Ingresso já utilizado`; código de ingresso gerado por `F3` para outro evento produz `Ingresso inválido para este evento`. | `F5` |
| **CF-05** | `D4: F1 → F6` | `R02`, `R04`, `R11` | Cancelar um evento publicado de `F1` através de `F6` (na página de gestão) remove imediatamente o evento da vitrine de `F1` e bloqueia em `F1` qualquer tentativa posterior de edição ou republicação do evento. | `F6` |
| **CF-06** | `D5: F3 → F6` | `R05`, `R08`, `R11` | Ao cancelar via `F6` um evento que possui ingressos `confirmed` e `pending` criados em `F3` (incluindo um `pending` de cartão lento final `0003` ou `0004`), em até 10 segundos `F3` reflete os confirmados como `refunded`, os pendentes como `cancelled` e as vagas disponíveis como `0`; após 45 segundos (resposta tardia do gateway), o `cancelled` permanece inalterado em `F3` e em "Meus ingressos". | `F6` |
| **CF-07** | `D6: F1 → F7` | `R04`, `R05`, `R12` | O painel de `F7` aparece na página de gestão de `F1`, reflete alterações de lotação feitas em `F1` no cálculo de `Vagas disponíveis` e exibe `Vagas disponíveis: 0` quando o estado do evento em `F1` passa para `cancelled`. | `F7` |
| **CF-08** | `D7: F3 → F7` | `R03`, `R05`, `R10`, `R12` | O painel de `F7` consolida corretamente os ingressos de `F3` de ambos os canais (vitrine e API): após compras confirmadas antes e depois de uma mudança de preço (ex.: 2× R$ 100,00 + 1× R$ 150,00), exibe `Confirmados: 3`, `Pendentes: 0`, `Vagas disponíveis: 0`, `Receita: R$ 350,00`, `Estornados: 0`; após check-in de 1 ingresso, atualiza `Check-ins: 1` mantendo `Confirmados: 3`. | `F7` |
| **CF-09** | `D8: F1 → F8` | `R02`, `R11` | Um evento criado em `F1` como rascunho não aparece em `GET /api/partner/events` (`F8`) e recebe `404 event_not_available` em `POST /api/partner/events/{eventId}/purchases`; após publicado em `F1`, aparece na listagem de `F8` com `priceCents` correspondente; após cancelado, desaparece novamente da listagem e volta a responder `404 event_not_available`. | `F8` |
| **CF-10** | `D9: F3 → F8` | `R05`, `R06`, `R07`, `R08`, `R09` | Compras feitas via `POST /api/partner/events/{eventId}/purchases` (`F8`) consomem o controle atômico de `F3`: reduzem `availableSeats` em `GET /api/partner/events` e fazem a vitrine exibir `Ingressos esgotados` (e a API retornar `409 sold_out`) quando esgotadas; após recusa do gateway, `GET /api/partner/tickets/{ticketId}` mostra `declined` e `availableSeats` volta a subir; ingressos comprados pela vitrine (`F3`) também são consultáveis em `GET /api/partner/tickets/{ticketId}` (`F8`). | `F8` |

### 6.2 Critérios Cross-Feature Transversais e Cadeias Multi-Feature

Estes critérios validam a camada transversal de acesso (`F2`) e os encontros entre 3 ou mais features onde historicamente ocorrem regressões:

| ID | Features envolvidas | Regras | Critério de Aceite Cross-Feature | Contrato responsável |
|---|---|---|---|---|
| **CF-11** | `F2 ↔ F1` (+ `F5`, `F6`, `F7`) | `R04`, `R13` | O Organizador B, um Participante e um Visitante não conseguem visualizar nenhum dado (nome, indicadores do painel ou ingressos) nem executar ações (editar, publicar, cancelar, check-in) ao acessar diretamente a URL da página de gestão de um evento pertencente ao Organizador A. | `F2` e `F1` |
| **CF-12** | `F2 ↔ F3` | `R06`, `R09`, `R13` | Um participante recém-cadastrado via `F2` consegue comprar um ingresso na vitrine (`F3`) e vê apenas seus próprios ingressos em "Meus ingressos"; ingressos comprados por outro participante ou pela API de parceiros (`F8`) nunca aparecem na lista "Meus ingressos" deste participante. | `F3` |
| **CF-13** | `F6 + F5 + F3` | `R10`, `R11` | Após cancelar um evento em `F6` que possuía um ingresso confirmado `C6` (agora `refunded` em `F3`), submeter `C6` no check-in de `F5` exibe exatamente `Evento cancelado` (ou a página de gestão exibe `Evento cancelado` no lugar do campo), jamais `Entrada liberada` nem `Ingresso não confirmado`. | `F5` e `F6` |
| **CF-14** | `F6 + F7 + F3` | `R05`, `R11`, `R12` | Após o cancelamento de um evento em `F6` que tinha 1 ingresso `confirmed` e 1 ingresso `pending`, em até 10 segundos o painel de `F7` exibe `Confirmados: 0`, `Pendentes: 0`, `Check-ins: 0`, `Vagas disponíveis: 0`, `Receita: R$ 0,00` e `Estornados: 1`, comprovando que estorno nunca é somado como receita. | `F7` e `F6` |
| **CF-15** | `F8 + F3 + F5 + F6 + F7` | `R05`, `R06`, `R09`, `R10`, `R11`, `R12` | Um ingresso comprado exclusivamente pela API de parceiros (`F8`) conta na ocupação de vagas (`F3`), entra nos indicadores e receita do painel (`F7`), tem seu código aceito e validado no check-in (`F5`, refletindo `checkedIn: true` em `GET /api/partner/tickets/{ticketId}`) e é transicionado para `refunded`/`cancelled` ao cancelar o evento (`F6`). | `F8` |

---

## 7. Matrizes de Rastreabilidade

### 7.1 Rastreabilidade Regras de Negócio (`R01`–`R13`) → Critérios de Aceite

| Regra | Features relacionadas | Critérios da Feature | Critérios Cross-Feature |
|---|---|---|---|
| **R01** | F1 | `F1-CA01`, `F1-CA02` | — |
| **R02** | F1, F3, F8 | `F1-CA03`, `F1-CA04`, `F3-CA03`, `F6-CA02`, `F8-CA02`, `F8-CA04` | `CF-01`, `CF-05`, `CF-09` |
| **R03** | F1, F3, F7 | `F1-CA05`, `F1-CA06`, `F3-CA08`, `F7-CA03` | `CF-02`, `CF-08` |
| **R04** | F1 (hospeda F5, F6, F7) | `F1-CA07` | `CF-05`, `CF-07`, `CF-11` |
| **R05** | F3, F1, F6, F7, F8 | `F3-CA01`, `F3-CA04`, `F6-CA03`, `F7-CA02`, `F7-CA04`, `F8-CA02` | `CF-02`, `CF-06`, `CF-07`, `CF-08`, `CF-10`, `CF-14`, `CF-15` |
| **R06** | F3, F4, F8 | `F3-CA01`, `F3-CA02`, `F3-CA03`, `F4-CA01`, `F4-CA02`, `F4-CA03`, `F4-CA04`, `F8-CA03`, `F8-CA04` | `CF-01`, `CF-03`, `CF-10`, `CF-12`, `CF-15` |
| **R07** | F3, F8 | `F3-CA05`, `F3-CA06`, `F8-CA04`, `F8-CA05` | `CF-10` |
| **R08** | F3, F4, F8 | `F3-CA04`, `F4-CA02`, `F4-CA03`, `F4-CA04`, `F8-CA06` | `CF-03`, `CF-06`, `CF-10` |
| **R09** | F3, F5, F8 | `F3-CA07`, `F8-CA03`, `F8-CA06` | `CF-03`, `CF-04`, `CF-10`, `CF-12`, `CF-15` |
| **R10** | F5 | `F5-CA01`, `F5-CA02`, `F5-CA03`, `F5-CA04`, `F5-CA05`, `F5-CA06`, `F8-CA06` | `CF-04`, `CF-08`, `CF-13`, `CF-15` |
| **R11** | F6, F3, F8 | `F6-CA01`, `F6-CA02`, `F6-CA03`, `F6-CA04`, `F7-CA04`, `F8-CA04` | `CF-05`, `CF-06`, `CF-09`, `CF-13`, `CF-14`, `CF-15` |
| **R12** | F7 | `F7-CA01`, `F7-CA02`, `F7-CA03`, `F7-CA04` | `CF-07`, `CF-08`, `CF-14`, `CF-15` |
| **R13** | F2 | `F2-CA01`, `F2-CA02`, `F2-CA03`, `F2-CA04`, `F2-CA05` | `CF-11`, `CF-12` |

### 7.2 Rastreabilidade Dependências do Grafo (`D1`–`D9`) → Critérios Cross-Feature

| Dependência | Aresta | Critérios Cross-Feature | Contrato responsável |
|---|---|---|---|
| **D1** | `F1 → F3` | `CF-01`, `CF-02` | `F3` |
| **D2** | `F4 → F3` | `CF-03` | `F3` |
| **D3** | `F3 → F5` | `CF-04` | `F5` |
| **D4** | `F1 → F6` | `CF-05` | `F6` |
| **D5** | `F3 → F6` | `CF-06` | `F6` |
| **D6** | `F1 → F7` | `CF-07` | `F7` |
| **D7** | `F3 → F7` | `CF-08` | `F7` |
| **D8** | `F1 → F8` | `CF-09` | `F8` |
| **D9** | `F3 → F8` | `CF-10` | `F8` |

---

## 8. Requisitos Operacionais e Restrições de Entrega

Para que todas as features funcionem de ponta a ponta no ambiente do avaliador (Linux/macOS com Docker, Git e Node.js LTS):

- **Subida com um único comando:** a partir de um clone limpo, um único comando documentado no `README.md` sobe todos os serviços necessários, aplica migrações e carrega a seed idempotente (2 organizadores, 1 participante e chave de parceiro), deixando o produto web e a API de parceiros acessíveis sem passos manuais extras.
- **Derrubada limpa:** um único comando encerra todos os serviços e containers iniciados pela subida, sem deixar portas abertas nem containers ativos; subir novamente após derrubar funciona sem erro.
- **Gates automatizados:** um único comando executa as verificações do projeto (tipagem, lint e testes automatizados, incluindo teste de concorrência para `R07`) e passa na `main`.
- **Modo padrão simulado:** o produto sobe e opera integralmente com o gateway simulado (`F4`), sem exigir nenhuma chave ou credencial externa de pagamento.
- **Persistência transacional:** estado de eventos, ingressos, reservas de vaga e agendamentos do gateway são persistidos em banco de dados relacional com controle transacional/atômico capaz de garantir `R07` sob concorrência real e `R11` contra respostas tardias.

---

## 9. Fora de Escopo

Estão explicitamente **fora de escopo** deste MVP e não devem ser implementados pelos agentes:

- **Infraestrutura de produção e deploy:** deploy em nuvem, domínios públicos, TLS/HTTPS de produção, CI/CD de publicação ou qualquer ambiente além da execução local via Docker.
- **Gateway real e mensageria:** integração com adquirentes/gateways reais de pagamento, estorno bancário real, disparo de e-mails transacionais, SMS, push ou webhooks para parceiros.
- **Aplicativo mobile e acabamento visual avançado:** apps nativos (iOS/Android) e requisitos estéticos/design elaborado — clareza funcional e atendimento exato aos rótulos e mensagens das regras têm prioridade absoluta.
- **Auto-cadastro de organizadores:** registro de novos organizadores pela interface ou API (organizadores existem exclusivamente via seed).
- **Recursos avançados de venda e bilheteria:** compra de mais de 1 ingresso por transação, carrinho de compras, múltiplos lotes ou tipos de ingresso (meia-entrada, VIP), cupons de desconto, taxas de serviço configuráveis e mapa de assentos numerados.
- **Autoatendimento de pós-venda pelo participante:** cancelamento de ingresso pelo participante, solicitação individual de estorno ou transferência de titularidade de ingresso entre contas.
- **Atualização em tempo real na interface:** WebSockets, Server-Sent Events (SSE) ou atualização automática sem recarregar a página; recarregar a página para visualizar o novo status ou painel é suficiente.
- **Gestão multi-fuso horário:** conversão automática de fusos horários por usuário ou seletor de timezone (usa-se um fuso consistente no sistema; datas de teste têm folga mínima de um dia).
- **Administração avançada de contas e parceiros:** recuperação/redefinição de senha, verificação de e-mail, login social (OAuth), painel super-admin ou cadastro/rotação dinâmica de múltiplas chaves `X-Api-Key`.
