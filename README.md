# Prueba Técnica — Desarrollador Senior en Agentes de IA

Entrega completa. La **Parte 3 (Implementación)** es código funcional en este
repo; las partes teóricas (1, 2, 4) están en `docs/`, cada una en su archivo
para que se lean sin ruido.

## Índice de entregables

| Parte | Peso | Entregable | Dónde |
|---|---|---|---|
| **1 — Conceptual** | 15% | Patrones de agentes, tool calling, memoria, evaluación | [`docs/parte-1-conceptual.md`](docs/parte-1-conceptual.md) |
| **2 — Code Review** | 20% | Análisis del agente Python (≥5 problemas + correcciones) | [`docs/parte-2-code-review.md`](docs/parte-2-code-review.md) |
| **3 — Implementación** | 45% | Agente de prospección B2B (TypeScript) — **este repo** | `src/` + este README |
| **4 — Diseño de sistema** | 20% | Arquitectura multi-agente para el laboratorio farmacéutico | [`docs/parte-4-diseno-sistema.md`](docs/parte-4-diseno-sistema.md) |

Documentos de apoyo de la Parte 3:
- **[`docs/parte-3-criterios.md`](docs/parte-3-criterios.md)** — cada criterio de la rúbrica respondido en una línea, con la referencia `archivo:línea` exacta.
- **[`TESTING.md`](TESTING.md)** — suite de pruebas: qué preguntar, happy vs. no-happy path, cómo intentar romperlo, y cómo determinar que el output cumple el requisito.

---

# Parte 3 — Agente de prospección B2B

Dado el nombre de una empresa, el agente investiga con tools y entrega un
**dossier de prospección** en JSON: datos básicos, señales de compra con fuente,
scoring 1–10 justificado, recomendación de primer contacto, y `dataGaps` (lo que
NO pudo averiguar — para no alucinar).

## Cómo correr

```bash
pnpm install
pnpm demo      # SIN API key: FakeLLM scriptado, imprime cada paso del bucle
pnpm test          # 13 tests deterministas (vitest)
pnpm typecheck # TypeScript estricto, sin errores
```

> **Nota — usamos pnpm, no npm.** pnpm es más seguro por diseño: instala las
> dependencias en un store con enlaces, así que un paquete solo puede importar
> lo que declaró explícitamente (sin acceso "fantasma" a dependencias
> transitivas como en npm), y los *build scripts* de terceros no corren salvo
> que los apruebes — aquí solo `esbuild` está permitido
> (`pnpm.onlyBuiltDependencies` en `package.json`). Si no tienes pnpm:
> `corepack enable && corepack prepare pnpm@latest --activate` o `brew install pnpm`.

`pnpm demo` corre **dos escenarios** de punta a punta e imprime cada decisión:
1. **Acme Robotics** — happy path: las tools estándar tienen todo → score alto.
2. **ThirdWish** — escalación: tools estándar vacías → `search_web` vacío →
   `ask_user` (human-in-the-loop) → fuentes alternativas → dossier parcial con
   `dataGaps` y score bajo.

## Correr con un LLM real (agnóstico de proveedor — 2 variables de entorno)

El agente no conoce al proveedor. Se configura con **dos env vars**; cambiar de
Claude a GPT (o cualquier modelo con tool calling) es cambiar un slug, sin tocar
código:

```bash
cp .env.example .env
# edita .env:
#   OPENROUTER_API_KEY=sk-or-...            (tu key de OpenRouter)
#   LLM_MODEL=anthropic/claude-sonnet-4.5   (o openai/gpt-4o, google/gemini-..., etc.)
pnpm demo:live
```

| Variable | Qué es | Ejemplos |
|---|---|---|
| `OPENROUTER_API_KEY` | Key de OpenRouter (empieza por `sk-or-`) | — |
| `LLM_MODEL` | Slug `provider/model` con soporte de tool calling | `anthropic/claude-sonnet-4.5`, `openai/gpt-4o`, `google/gemini-2.5-flash` |

Usamos **OpenRouter** (API compatible con OpenAI) precisamente para que un solo
cliente sirva a Claude, GPT, Gemini... Sin key, todo el sistema funciona con
`FakeLLM` (respuestas scriptadas) — demo y tests corren sin red ni coste.

En modo `--live`, la tool `ask_user` lee tu respuesta por terminal: ahí pruebas
el human-in-the-loop real (sugiérele fuentes cuando se atasca).

### Elegir qué empresa investigar en live (`--company`)

En live conduce el modelo real, así que el guion se ignora y **puedes pasarle la
empresa que quieras** por CLI (esto solo aplica a `--live`; en mock el guion es
fijo y determinista):

```bash
pnpm demo:live -- --company="Stripe"
```

Este modo es **no-interactivo a propósito**: si la tool `ask_user` se dispara,
recibe una sugerencia ya preparada y responde al instante — **nunca se bloquea
esperando que escribas por teclado**. Es una corrida de un solo tiro "investiga
la empresa X".

**En live, las tools buscan de verdad en la web** (LLM-first): cada una ejecuta
una búsqueda real vía OpenRouter (`:online`, respaldada por Google) y le pasa el
resultado al LLM — no hay data hardcodeada. `get_company_data` busca firmográfica,
`get_recent_news` noticias/señales, `search_alternative_source` scopea por dominio
(`site:crunchbase.com`, `site:forbes.com`, registro mercantil/`cámara de comercio`...)
y `search_web` es el fallback general. LinkedIn/Instagram/Facebook devuelven `error`
a propósito (necesitan API autenticada). Cada dato cita su URL; lo que no se
encuentra va a `dataGaps`, nunca se inventa. Por eso `--company="Stripe"` (o
cualquier empresa real) devuelve datos reales.

Sin `--company`, el live corre los dos escenarios de siempre (Acme + ThirdWish).
El **mock** solo actúa como fallback offline: en `pnpm demo` y en los tests (sin API
key) las tools usan un dataset determinista (`Acme Robotics`, `Nimbus Health`,
`ThirdWish`, `Rappi`) para correr sin red y ser reproducibles.

## Arquitectura

Patrón **ReAct** (razonar → actuar → observar). Elegido sobre Plan-and-Execute
porque la investigación es exploratoria: cada resultado de tool decide el
siguiente paso (news vacío → cae a `search_web` → a fuentes alternativas → a
`ask_user`). Un plan fijado por adelantado no puede reaccionar a eso.
Justificación completa en [`docs/parte-1-conceptual.md`](docs/parte-1-conceptual.md) §1.1.

```
                 ┌────────────────────────────────────────────┐
                 │            ProspectingAgent                │
                 │  (bucle ReAct, system prompt, maxIter)     │
                 └────────┬──────────────────────┬────────────┘
                          │ HistoryEntry[]       │ execute(name, args)
                          │ (formato neutral)    │
                 ┌────────▼─────────┐   ┌────────▼────────────┐
                 │    LLMClient     │   │    ToolRegistry     │
                 │ ┌──────────────┐ │   │ validación (zod)    │
                 │ │   FakeLLM    │ │   │ timeout + retry     │
                 │ │ OpenRouter   │ │   │ cache TTL + logs    │
                 │ └──────────────┘ │   └────────┬────────────┘
                 └──────────────────┘   ┌────────▼────────────────────────┐
                                        │ get_company_data                │
                                        │ get_recent_news                 │  estándar
                                        │ search_web  ······ fallback     │
                                        │ search_alternative_source ····· │  escalada
                                        │ ask_user ·········· human-in-loop│
                                        └─────────────────────────────────┘

Bucle:  LLM decide ──► ¿pide tools?
          │                ├─ submit_dossier ─► zod valida ─► ✓ Dossier (fin)
          │                │                        └─ ✗ error como tool result
          │                │                             (el modelo se autocorrige)
          │                └─ tool de research ─► registry ─► ToolResult (ok|empty|error)
          └─ solo texto ─► recordatorio de entregar ─► repite (hasta maxIterations)
```

### Escalera de fallback (la decisión de "seguir buscando o entregar")

El system prompt define una **escalera**: el agente sube solo lo que necesita y
decide cuándo tiene suficiente para entregar (regla de suficiencia — no gasta
llamadas de más).

```
1. get_company_data + get_recent_news   (fuentes estándar)
2. search_web                           (fallback general)
3. search_alternative_source(nombrada)  (crunchbase, forbes, techcrunch, x...)
4. ask_user                             (pide al humano qué fuentes fiables probar)
5. submit_dossier                       (entrega; lo que falte → dataGaps, baja score)
```

**Memoria de fiabilidad de fuentes** (`SourceMemory`, aprendizaje interno por
corrida): una fuente que devuelve datos útiles se marca *trusted* y se reutiliza;
una que devuelve vacío repetido se *bloquea* y el agente deja de gastar llamadas
en ella. Así el humano puede sugerir fuentes (Forbes, X/Twitter, portales de
noticias, bases de inversión) y el agente aprende cuáles sirven.

### Orden de lectura del código

1. `src/schemas.ts` — contratos (Dossier, ToolResult). Todo apunta aquí.
2. `src/tools.ts` — interfaz Tool + ToolRegistry (validación/timeout/retry/cache) + tools mock + SourceMemory.
3. `src/llm.ts` — protocolo neutral, FakeLLM, OpenRouterClient.
4. `src/agent.ts` — el bucle ReAct y el system prompt.
5. `src/demo.ts` y `src/agent.test.ts` — todo junto en acción.

## Las 3 decisiones de diseño clave

**1. Salida estructurada por tool-use forzado.** El modelo solo entrega llamando
a `submit_dossier`, cuyo schema es el JSON Schema del `Dossier` (zod →
`z.toJSONSchema`). Nunca se parsea texto libre. Si la validación falla, el error
zod vuelve como tool result y el modelo se autocorrige. *Trade-off:* una
iteración extra en el peor caso a cambio de JSON válido garantizado.

**2. Las tools nunca lanzan hacia el orquestador.** `ToolRegistry.execute()`
siempre devuelve `ToolResult` (`ok | empty | error`). Timeout, 500 del upstream,
args inválidos o fuente bloqueada se vuelven información que el agente refleja en
`dataGaps` — degradación controlada, nunca un crash. *Trade-off:* el llamante
mira `status` en vez de confiar en excepciones; a cambio, un único sitio con
timeout/retry/cache/logs.

**3. Historia neutral → proveedor intercambiable.** El agente conversa en su
formato (`HistoryEntry`, unión discriminada) y cada `LLMClient` lo traduce. Los
dos env vars bastan para cambiar de modelo; `FakeLLM` da tests deterministas sin
red. *Trade-off:* una capa de traducción (~40 líneas) a cambio de testabilidad
total y cero lock-in.

## Manejo de errores

| Fallo | Mecanismo | Qué ve el agente |
|---|---|---|
| Tool lenta | `Promise.race` contra timer (5s default) | `error: "timed out after Xms"` |
| Tool lanza (transitorio) | Retry con backoff lineal (2 reintentos) | `error` tras agotar intentos |
| Error de dominio (fuente bloqueada) | La tool devuelve `error` — sin reintento | `error` inmediato |
| Args inválidos del LLM | Validación zod ANTES de ejecutar | `error` que enseña a corregir |
| Tool desconocida | Lookup en registry | `error` con la lista de tools disponibles |
| Empresa sin datos | Estado `empty` (≠ error) | Lo registra en `dataGaps`, baja el score |
| Dossier inválido | zod rechaza el submit | Error de validación → reintento autocorregido |
| Modelo nunca entrega | `maxIterations` (10 default) | `AgentError` con la historia completa |
| JSON malformado en tool call | Parse defensivo en el cliente | zod lo rechaza con mensaje |

## Bonus implementados

- **Cache TTL** en memoria por `(tool, args)`; solo cachea éxitos → 2ª llamada idéntica `cached: true`.
- **Observabilidad**: logger estructurado inyectable `(event, ctx)` — cada iteración, tool call, resultado, cache hit, escalada y submit queda registrado. En el demo se ve por consola; en producción se enchufa a pino/Datadog sin tocar el agente.
- Streaming omitido a propósito: la entrega es una tool call validada con zod, no texto libre; streamear JSON parcial no aporta al caso de uso.

## Mocks

Cada tool tiene **dos implementaciones detrás de la misma interfaz `Tool`**:

- **Live (LLM-first):** con una `webSearch` inyectada (ver `makeOpenRouterWebSearch`
  en `src/llm.ts`), cada tool hace una **búsqueda web real** vía OpenRouter `:online`
  y le pasa el texto al LLM. Las tools son, en la práctica, queries scopeadas a las
  fuentes: `get_company_data` (firmográfica), `get_recent_news` (noticias/señales),
  `search_alternative_source` (scope `site:crunchbase.com`, `site:forbes.com`,
  `site:techcrunch.com`, `site:bloomberg.com`, registro mercantil/`cámara de comercio`;
  el nombre se normaliza) y `search_web` (fallback general). LinkedIn/Instagram/Facebook
  → `error` (necesitan API autenticada).
- **Offline (mock):** sin `webSearch` (`pnpm demo` y los 13 tests, sin API key) usan
  un dataset determinista — `Acme Robotics`, `Nimbus Health`, `ThirdWish`, `Rappi` —
  para correr sin red y ser reproducibles. Cualquier otra empresa → `empty` y ruta de
  `dataGaps`.

Los **contratos son de producción** en ambos casos (schemas zod, estados `ok/empty/
error`, retry/timeout, validación de salida). Lo único que cambia entre offline y live
es el cuerpo de `execute`.
