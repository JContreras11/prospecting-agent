# Parte 3 — Qué se ejecuta y dónde cumple la rúbrica

Este documento tiene dos mitades. La primera es **lo que realmente se ejecuta**: los comandos, cómo le paso la empresa que quiero investigar, y la salida real de cada corrida (mock y live, con logs). La segunda es el **mapa de la rúbrica**: cada criterio respondido en una línea, apuntando al `archivo:línea` exacto. Quiero que quien evalúe pueda correrlo en un minuto y, a la vez, saltar directo al código que cumple cada punto.

> Uso **pnpm** (es lo que estandaricé en el repo por seguridad — ver la nota en el README).

---

## A. Cómo se ejecuta

Hay dos modos, y la diferencia importa para entender qué puedo controlar en cada uno:

```bash
pnpm install
pnpm demo        # MOCK  — FakeLLM scriptado, sin API key, sin red. Determinista.
pnpm test        # 13 tests deterministas (vitest)
pnpm typecheck   # TypeScript estricto, sin errores

pnpm demo:live   # LIVE  — LLM real vía OpenRouter (necesita .env con OPENROUTER_API_KEY + LLM_MODEL)
```

**La diferencia clave entre mock y live** (esto es lo que preguntabas):

- En **mock**, el `FakeLLM` reproduce un guion fijo. Por eso la empresa está horneada en el script y **no se puede cambiar por CLI** — el objetivo del mock es ser 100% determinista para los tests y la demo reproducible.
- En **live**, quien conduce el bucle es el modelo real, así que el guion se ignora y **puedo pasarle la empresa que quiera investigar** por línea de comandos:

```bash
# Investiga la empresa REAL que YO le paso (solo tiene sentido en --live):
pnpm demo:live -- --company="Stripe"
```

Si no paso `--company`, el live corre los dos escenarios de siempre (Acme + ThirdWish). Si lo paso, corre un único escenario investigando esa empresa.

> **Nota sobre stdin en live.** El modo `--company` es **no-interactivo a propósito**: si la tool `ask_user` se dispara, recibe una sugerencia ya preparada y responde al instante — nunca se bloquea esperando que escriba por teclado. No necesito pipe.

### LLM-first: en live las tools buscan de verdad en la web

Este es el punto importante y donde más ajusté el diseño. **En modo live, las tools NO devuelven data mockeada: cada una ejecuta una búsqueda web real** vía OpenRouter (`:online`, búsqueda respaldada por Google), y le pasa el resultado al LLM para que lo sintetice. Las "tools" son, en la práctica, queries scopeadas a las fuentes:

- `get_company_data` → busca firmográfica real (qué hace, sector, sede, tamaño, fundación).
- `get_recent_news` → busca noticias/señales recientes reales (funding, hiring, expansión, liderazgo).
- `search_alternative_source` → búsqueda **scopeada por dominio** (`site:crunchbase.com`, `site:forbes.com`, `site:techcrunch.com`, `site:bloomberg.com`, registro mercantil/`cámara de comercio`...). LinkedIn/Instagram/Facebook devuelven `error` a propósito: requieren API autenticada, no se intentan.
- `search_web` → búsqueda web general; es el **fallback que sí o sí trae información**.

Cada resultado cita su URL de fuente. Lo que la búsqueda no encuentra va a `dataGaps` — nunca se inventa (anti-alucinación). Por eso `--company="Stripe"` (o cualquier empresa real) devuelve datos reales, no un stub.

El **mock** solo sobrevive como *fallback offline*: cuando NO hay `webSearch` inyectado (es decir, `pnpm demo` y los 13 tests, sin API key), las tools usan un pequeño dataset determinista (Acme, Nimbus, ThirdWish, Rappi) para que el proyecto corra sin red y las pruebas sean reproducibles. Producción/live = web real; tests/offline = mock determinista. Misma interfaz de tool, dos implementaciones.

---

## B. Qué se ejecuta, paso a paso (salida real)

### B.1 — MOCK, escenario feliz: Acme Robotics

Standard tools tienen todo; el agente no escala porque no le hace falta (decisión de suficiencia correcta): 2 tools y entrega.

```
=== Acme Robotics — happy path (FakeLLM) ===

  ── iteration 1 ──
    call   get_company_data            {"companyName":"Acme Robotics"}
    ok     get_company_data
    call   get_recent_news             {"companyName":"Acme Robotics","monthsBack":6}
    ok     get_recent_news

  ── iteration 2 ──

  done   dossier ready for Acme Robotics
```
**Dossier:** `score: 9`, 3 `buyingSignals` (cada una con su `source`), `dataGaps: []`.

### B.2 — MOCK, escalación completa: ThirdWish

ThirdWish no está en las fuentes estándar, así que el agente sube toda la escalera: estándar `empty` → `search_web` `empty` → `ask_user` (human-in-the-loop) → fuentes alternativas (crunchbase + techcrunch, ambas `ok`) → entrega parcial con `dataGaps`.

```
=== ThirdWish — escalation + fallback (FakeLLM) ===

  ── iteration 1 ──
    call   get_company_data            {"companyName":"ThirdWish"}
    empty  get_company_data
    call   get_recent_news             {"companyName":"ThirdWish"}
    empty  get_recent_news

  ── iteration 2 ──
    call   search_web                  {"query":"ThirdWish company"}
    empty  search_web

  ── iteration 3 ──
    call   ask_user                    {"question":"Standard sources have nothing on ThirdWish. Which reliable sources should I try?"}
    ok     ask_user

  ── iteration 4 ──
    call   search_alternative_source   {"source":"crunchbase","query":"ThirdWish"}
    ok     search_alternative_source
    call   search_alternative_source   {"source":"techcrunch","query":"ThirdWish"}
    ok     search_alternative_source

  ── iteration 5 ──

  done   dossier ready for ThirdWish
```
**Dossier:** `score: 4`, 2 señales desde crunchbase/techcrunch, `dataGaps` con 2 entradas (location no confirmada + sin registro en fuentes estándar). Un dossier parcial y honesto, no inventado.

### B.3 — LIVE con búsqueda web REAL: Stripe (empresa real, fuera de todo mock)

Corrido con `pnpm demo:live -- --company="Stripe"` (sin pipe, no se bloquea), modelo `anthropic/claude-sonnet-4.5`. Stripe **no está en ningún dataset mock**: los datos salen de búsquedas web reales (OpenRouter `:online`). `get_company_data` y `get_recent_news` traen firmográfica y noticias reales de 2026 con URLs; con eso el agente ya tiene suficiente y entrega (regla de suficiencia): 2 iteraciones.

```
=== Stripe — live research (OpenRouter) ===

  ── iteration 1 ──
    call   get_company_data            {"companyName":"Stripe"}
    ok     get_company_data
    call   get_recent_news             {"companyName":"Stripe","monthsBack":6}
    ok     get_recent_news

  ── iteration 2 ──

  done   dossier ready for Stripe
```
**Dossier (live, datos reales):** `score: 10`, firmográfica real (8,500 empleados, sede en South San Francisco + Dublín), 7 `buyingSignals` cada una con URL de fuente real (`stripe.com`, `fortune.com`, `crowdfundinsider.com`...), `dataGaps: []`. Extracto:
```json
{
  "companyName": "Stripe",
  "basicData": {
    "description": "Stripe operates an online financial infrastructure platform (payment processing software and APIs) for e-commerce and mobile apps.",
    "sector": "Financial Services / FinTech / Payment Processing",
    "estimatedSize": "8,500 employees",
    "location": "South San Francisco, California, US (dual-HQ with Dublin, Ireland)"
  },
  "buyingSignals": [
    { "signal": "New CRO Tyler Bryson appointed; Eileen O'Mara named vice chair (2026)", "source": "get_recent_news - stripe.com" },
    { "signal": "Announced Agentic Commerce Suite + 288 new products at Sessions 2026 (April 2026)", "source": "get_recent_news - fintechasia.ph" },
    { "signal": "Launched Open USD (OUSD) stablecoin consortium with Visa (June 2026)", "source": "get_recent_news - fortune.com" },
    { "signal": "Bridge (Stripe) secured MiCA + EMI authorizations across the EU (July 2026)", "source": "get_recent_news - crowdfundinsider.com" }
  ],
  "scoring": { "score": 10, "justification": "Señales fuertes y recientes en múltiples dimensiones (288 productos, nuevo CRO, expansión EU, inversión en IA/stablecoins); firmográfica completa." },
  "recommendation": "Abrir con la expansión de producto y el nuevo CRO; Tyler Bryson como punto de entrada para soluciones que habiliten ingresos.",
  "dataGaps": []
}
```

> Detalle real: el nº de empleados, la sede y las noticias 2026 **no están hardcodeados** — vienen de la búsqueda web. Corre `--company` con cualquier empresa real y verás datos reales; lo que la web no confirme va a `dataGaps`, nunca se inventa.

### B.4 — Mock vs Live: dos implementaciones de la misma tool

El mismo `get_company_data` tiene dos comportamientos según si hay búsqueda web inyectada:

| | Mock (`pnpm demo`, sin key) | Live (`--company`, con key) |
|---|---|---|
| Quién conduce el bucle | `FakeLLM` (guion fijo) | modelo real, elige su camino |
| De dónde salen los datos | dataset offline determinista | **búsqueda web real** (`:online`) |
| Determinismo | byte-idéntico siempre | redacta distinto cada vez |
| Empresas que resuelve | solo las del dataset | **cualquier empresa real** |
| Valida contra `DossierSchema` | sí | sí |
| Señales con `source` / `dataGaps` honesto | sí | sí (URLs reales) |

El mock existe solo para que los 13 tests y `pnpm demo` corran sin red y sean reproducibles. En live, **la tool ES la búsqueda web**. Misma interfaz (`Tool`), misma validación de salida, mismo bucle ReAct — cambia únicamente el `execute`. Eso es lo que hace el diseño LLM-first y a la vez testeable.

---

## C. Mapa de la rúbrica → dónde está en el código

### Arquitectura del agente (10/45) — ¿separación limpia? ¿extensible?
Tres capas que apuntan hacia dentro; el agente no conoce ni al proveedor ni la implementación de las tools.
- **Orquestación:** `src/agent.ts:69` `ProspectingAgent` — solo el bucle ReAct.
- **Tools:** `src/tools.ts:38` `ToolRegistry` — validación/timeout/retry/cache en un único sitio.
- **Prompt:** `src/agent.ts:21` `SYSTEM_PROMPT` — aislado, editable sin tocar lógica.
- **Proveedor:** `src/llm.ts` — `LLMClient` con `FakeLLM` y `OpenRouterClient` intercambiables (por eso el mock es determinista y el live pasa la empresa por CLI, sin cambiar el agente).
- **Extensible:** añadir una tool = un objeto + `registry.register(tool)` (`src/tools.ts:58`); el bucle NO cambia. Prueba viva: `ask_user` y `search_alternative_source` se añadieron así, sin tocar `agent.ts`.

### Calidad del system prompt (8/45) — ¿guía con precisión? ¿restricciones, formato?
Un solo string (`src/agent.ts:21`) que contiene:
- **Proceso:** escalera de fallback numerada (estándar → `search_web` → fuente alternativa → `ask_user` → entregar).
- **Suficiencia:** regla explícita de cuándo PARAR de buscar y entregar (no gastar llamadas de más). Se ve en Acme: 2 tools y entrega.
- **Anti-alucinación:** todo claim traza a un tool result; `empty`/`error` → `dataGaps`, nunca inventar. Se ve en Rappi live: el nº exacto de empleados y las iniciativas de contratación no salieron de ninguna fuente, así que van a `dataGaps` en vez de inventarse.
- **Rúbrica de scoring 1–10** explícita por tramos.
- **Formato de salida:** entrega ÚNICAMENTE vía `submit_dossier` (nunca texto libre).

### Manejo de errores (8/45) — ¿retry? ¿fallback? ¿timeout?
Todo centralizado en `ToolRegistry.execute` (`src/tools.ts:73`), que **nunca lanza**:
- **Timeout:** `src/tools.ts:123` `withTimeout` (`Promise.race` contra timer).
- **Retry con backoff lineal:** `src/tools.ts:91`–`110`.
- **Fallback:** escalera en el prompt + `SourceMemory` (`src/tools.ts:251`) bloquea fuentes inútiles tras 2 fallos. Se ve en el live de Rappi: `linkedin`/`bloomberg` vacías se descartan y el agente no insiste; salta a forbes y a la cámara de comercio, que sí dan datos.
- **Args inválidos:** validación zod antes de ejecutar (`src/tools.ts:79`).
- **Nunca entrega:** `maxIterations` → `AgentError` con historia (`src/agent.ts:127`).
- Tabla completa de modos de fallo en el README.

### Diseño de tools (7/45) — contratos claros, validación de inputs, outputs tipados
- **Contrato:** interfaz `Tool` (`src/tools.ts:23`) = nombre + description + schema zod + execute.
- **Validación de input:** `schema.safeParse` antes de ejecutar; error que enseña a corregir (`src/tools.ts:79`).
- **Output tipado:** `ToolResult` con `status: ok | empty | error` (`src/schemas.ts:51`); `empty` ≠ `error` (distingue "no hay datos" de "falló").
- **Descriptions con fronteras:** ej. `get_company_data` dice "STRUCTURAL data only — for news use get_recent_news" (`src/tools.ts:191`) para que el modelo no confunda tools.
- **Schemas expuestos al LLM:** `registry.specs()` → JSON Schema vía `z.toJSONSchema` (`src/tools.ts:64`).

### Código limpio y testeable (7/45) — legibilidad, estructura, ≥1 test significativo
- **13 tests deterministas** (`src/agent.test.ts`), sin red ni API key, gracias a `FakeLLM`.
- **Test de flujo completo:** research con 2 tools + entrega → Dossier válido.
- **Tests de caminos difíciles:** autocorrección de submit inválido, escalación a fuente alternativa (con ThirdWish), bloqueo de fuente, tool que lanza, timeout, cache, args inválidos, agotamiento de iteraciones.
- `pnpm test` verde (13/13), `pnpm typecheck` sin errores (TypeScript estricto + `noUncheckedIndexedAccess`).

### Output estructurado (5/45) — JSON válido, schema definido, campos consistentes
- **Schema único:** `DossierSchema` (zod) en `src/schemas.ts:13` — fuente de verdad.
- **Válido por construcción:** el modelo solo entrega llamando a `submit_dossier`, cuyo input schema ES `DossierSchema` (`src/agent.ts:74`). Si no valida, el error vuelve como tool result y el modelo se autocorrige (`src/agent.ts:135` `trySubmit`).
- **Campos consistentes:** `score` forzado a entero 1–10, `buyingSignals` siempre con `source`, `dataGaps` siempre presente. Imposible que salga un JSON fuera de contrato — y lo confirman las dos corridas de ThirdWish (mock y live), ambas válidas pese a redactar distinto.
