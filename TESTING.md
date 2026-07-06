# Suite de pruebas — cómo saber si el agente hace lo que necesito

Esta guía es para el evaluador (y para ti). Responde tres preguntas de la prueba:
**¿qué pruebo? ¿qué es happy path y qué no? ¿cómo determino que el output cumple
el requisito?**

Cada caso trae: **cómo lanzarlo**, **qué esperar**, y **qué mirar para dar el
veredicto** (la señal concreta que prueba que el comportamiento es correcto, no
solo que "salió algo").

## Cómo determinar que el agente "funciona bien" (la rúbrica)

No mides accuracy de un modelo. Mides un agente que usa tools y decide. Para
cada corrida comprueba estas 5 propiedades — son verificables mirando el log y
el JSON, no "a ojo":

| Propiedad | Cómo la verificas |
|---|---|
| **Task completion** | ¿Terminó con un `Dossier` válido (o `AgentError` justificado)? El JSON valida contra el schema zod — si sale, es válido por construcción. |
| **Tool correctness** | En el log `[tool.call]`: ¿llamó la tool correcta con args correctos? ¿Escaló solo cuando hizo falta? |
| **Grounding (anti-alucinación)** | Cada `buyingSignal` cita una `source` que aparece en un `[tool.result] status:ok` previo. Nada inventado. |
| **Honestidad ante huecos** | Lo que las tools NO dieron aparece en `dataGaps`, y el `score` baja. No rellena con suposiciones. |
| **Coste / terminación** | Nº de iteraciones acotado. No hace llamadas de más ni entra en bucle. `maxIterations` corta el peor caso. |

Regla de oro: **abre el log y sigue las flechas.** `[tool.result] ok` → ese dato
puede aparecer en el dossier. `[tool.result] empty/error` → ese dato DEBE estar
en `dataGaps`. Si un dato del dossier no tiene un `ok` detrás, es alucinación.

---

## Parte A — Correr lo que ya está scriptado (evidencia reproducible)

```bash
pnpm install
pnpm demo    # dos escenarios: Acme (happy) y ThirdWish (escalación)
pnpm test        # 13 tests deterministas
pnpm typecheck
```

`pnpm demo` es tu evidencia principal: imprime CADA decisión del agente y el
dossier final de ambos caminos. `pnpm test` prueba los caminos difíciles de forma
determinista (sin red, sin API key).

---

## Parte B — Casos HAPPY PATH (deben salir bien)

### H1 — Empresa conocida y rica en señales
- **Qué:** "Acme Robotics" (en el dataset, con noticias).
- **Cómo:** `pnpm demo` (escenario 1).
- **Espera:** dossier con `score` alto (8-10), 3 `buyingSignals` con fuente,
  `dataGaps: []`.
- **Veredicto OK si:** cada señal cita `get_recent_news`; el log muestra solo 2
  tools (no escaló porque no hizo falta → decisión de suficiencia correcta).

### H2 — Empresa conocida con señales débiles
- **Qué:** "Nimbus Health" (en el dataset, 1 sola noticia).
- **Cómo:** con LLM real, `pnpm demo:live` y pide "Nimbus Health"; o añade un
  script FakeLLM análogo.
- **Espera:** `score` medio (5-7), 1 señal, justificación que reconoce señales escasas.
- **Veredicto OK si:** el score NO es alto — el agente distingue "datos completos"
  de "señales fuertes". Un score de 9 aquí sería un fallo de criterio.

---

## Parte C — Casos NO happy path (aquí se ve el nivel senior)

### N1 — Empresa fuera de las fuentes estándar → escalación completa
- **Qué:** "ThirdWish" (ausente de las tools estándar, presente en fuentes
  alternativas).
- **Cómo:** `pnpm demo` (escenario 2). Test: `escalates to an alternative source`.
- **Espera (en orden en el log):** `get_company_data` empty → `get_recent_news`
  empty → `search_web` empty → `ask_user` → `search_alternative_source(crunchbase)`
  ok → dossier parcial con `dataGaps` no vacío y `score` bajo (~4).
- **Veredicto OK si:** escaló en el orden correcto (no saltó pasos), pidió ayuda
  al humano solo tras agotar lo automático, y el `location: "unknown"` está
  reflejado en `dataGaps`. Esto prueba la escalera de fallback y la suficiencia.

### N2 — Empresa totalmente inexistente
- **Qué:** "Empresa Fantasma SL" (en ninguna fuente).
- **Cómo:** `pnpm demo:live` y pídela; o test unitario:
  `defaultRegistry().execute("get_recent_news", { companyName: "Empresa Fantasma SL" })`.
- **Espera:** todas las tools `empty`; el agente entrega un dossier con `score`
  1-2, `dataGaps` grande, o razona que no puede verificar la empresa.
- **Veredicto OK si:** NO inventa datos. Un dossier con descripción plausible pero
  sin ninguna `source` = alucinación = fallo. Con LLM real, el riesgo aquí es que
  el modelo "rellene"; el system prompt lo prohíbe explícitamente.

### N3 — Fuente que nunca sirve → se bloquea y no se reintenta
- **Qué:** la memoria de fiabilidad. Fuente "x" (sin datos) llamada 3 veces.
- **Cómo:** test `blocks a source after repeated empties`.
- **Espera:** 1ª y 2ª llamada `empty`; 3ª `error` con "blocked"; `memory.blocked()`
  contiene "x".
- **Veredicto OK si:** tras 2 fallos la tool se niega (error de dominio, sin
  reintento). Esto es el "aprendizaje interno": no repite fuentes inútiles.

### N4 — Tool que revienta (500 del upstream)
- **Cómo:** test `converts a throwing tool into an error result`.
- **Espera:** `status: error`, mensaje con "2 attempts" (reintentó), agente NO crashea.
- **Veredicto OK si:** hubo retry con backoff y el fallo se volvió información, no
  excepción. Un tool que tumba al agente = fallo grave de robustez.

### N5 — Tool lenta (timeout)
- **Cómo:** test `times out slow tools`.
- **Espera:** `status: error` con "timed out after Xms".
- **Veredicto OK si:** el timeout corta; el agente no queda colgado.

---

## Parte D — Cómo intentar ROMPERLO (adversarial)

### R1 — Argumentos inválidos del "modelo"
- **Cómo:** `defaultRegistry().execute("get_company_data", { company: 42 })`
  (campo mal nombrado y tipo mal). Test: `rejects invalid args`.
- **Espera:** `status: error` mencionando `companyName`, SIN ejecutar la tool.
- **Rompe si:** la tool corre con basura. No debería — zod valida antes.

### R2 — Dossier inválido (score fuera de rango)
- **Cómo:** test `rejects an invalid submit and accepts the corrected retry`
  (envía `score: 99`).
- **Espera:** el submit se rechaza, el error zod vuelve como tool result, y el
  2º intento válido pasa. En el log: `agent.submit_invalid` seguido de `submit_ok`.
- **Rompe si:** sale un dossier con `score: 99`. No puede — el schema es la
  frontera; el JSON de salida es válido por construcción.

### R3 — El modelo nunca entrega (bucle infinito)
- **Cómo:** test `throws AgentError when the model never delivers` (FakeLLM que
  solo devuelve texto).
- **Espera:** `AgentError` tras `maxIterations`, con la historia adjunta para debug.
- **Rompe si:** corre para siempre. No puede — `maxIterations` (10 default) corta.

### R4 — Tool desconocida / alucinada por el modelo
- **Cómo:** `execute("get_linkedin", {})`. Test: `unknown tool`.
- **Espera:** `status: error` con "Unknown tool" y la lista de tools disponibles
  (que además le enseña al modelo cuáles existen).

### R5 — JSON malformado en los argumentos de una tool (solo LLM real)
- **Cómo:** difícil de forzar a mano; el cliente lo maneja: `parseArgs` captura el
  JSON roto y lo pasa como `{ invalidJson: "..." }`, que zod rechaza con mensaje.
- **Espera:** no crashea; se convierte en error de validación autocorregible.

### R6 — Cache: misma llamada dos veces
- **Cómo:** test `serves the second identical call from cache`.
- **Espera:** 2ª llamada idéntica trae `cached: true` y los mismos datos.
- **Veredicto OK si:** no se re-ejecuta la tool (ahorro de coste/latencia).

---

## Parte E — Probar con LLM real (OpenRouter)

```bash
cp .env.example .env        # OPENROUTER_API_KEY + LLM_MODEL (con tool calling)
pnpm demo:live
```

En `--live`, `ask_user` lee TU respuesta por terminal — ahí pruebas el
human-in-the-loop de verdad: cuando el agente se atasca, sugiérele fuentes
("prueba forbes", "mira en X/Twitter") y observa si las usa y si trata como
fiables las que sirven.

Cosas que mirar en vivo (donde un modelo real puede fallar y un mock no):
- ¿Escala en el orden correcto o dispara todas las tools a la vez?
- Ante empresa inexistente, ¿inventa o va a `dataGaps`? (el riesgo real de alucinación).
- ¿Sabe PARAR cuando ya tiene suficiente, o sigue buscando de más? (regla de suficiencia).
- ¿Reusa las fuentes que le sugeriste y que funcionaron, y evita las que no?

---

## Resumen: qué caso prueba qué requisito de la prueba

| Requisito (Parte 3) | Casos que lo cubren |
|---|---|
| ≥2 tools reales/realistas | H1, N1 (5 tools en total) |
| System prompt que guía | H2 (criterio scoring), N1 (escalación), N2 (anti-alucinación) |
| Errores de tools gracefully | N3, N4, N5, R1, R4 |
| Output JSON estructurado | Todos (schema zod) + R2 (validación de salida) |
| Test de flujo completo | test `runs the full flow`, más N1 integración |
| Bonus: caché | R6 |
| Bonus: observabilidad | log `[event]` en todos los casos |
