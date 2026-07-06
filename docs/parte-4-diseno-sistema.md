# Parte 4 — Diseño de sistema

Aquí diseño una plataforma multi-agente que captura el conocimiento de los mejores visitadores médicos, perfila a cada médico desde el CRM, prepara al visitador antes de cada visita y analiza la grabación después. No parto de cero: reutilizo a propósito los patrones que ya demostré funcionando en la Parte 3 (escalada de fallback, `dataGaps` explícitos y `ask_user` para el human-in-the-loop), porque prefiero un sistema coherente y defendible a uno lleno de ideas nuevas sin probar.

La idea que gobierna todo el diseño, y que quiero dejar clara desde el principio: **el sistema no solo aprende de lo que funciona, aprende igual o más de lo que NO funciona.** Una entrevista con un top-50 no es solo "estas son mis mejores frases"; es también "esta visita la perdí porque empujé precio antes de mostrar evidencia". Ese caso negativo, en retrospectiva, vale oro para preparar al resto. Por eso las entrevistas alimentan sobre todo dos cosas: las recomendaciones y la preparación del coaching.

> **Nota — de dónde viene esto.** En la Parte 1.4 ya defendí que un agente que aprende de verdad "aprende de los casos positivos y negativos". Aquí lo hago arquitectura: hay un camino explícito para que un caso que salió mal se convierta en un anti-patrón que previene al siguiente visitador.

---

## 0. Cómo lo abordo (los principios antes de dibujar cajas)

Antes de las cajas, cuatro decisiones que condicionan todo lo demás. Las pongo primero porque, como en la Parte 1, para mí el "cómo lo abordaría" pesa más que el diagrama bonito.

1. **Contratos tipados, no texto libre.** Igual que en la Parte 3 el `Dossier` es un schema zod validado y no un string, aquí cada artefacto que cruza de un agente a otro —perfil de médico, playbook, brief de visita, feedback— es un schema versionado y validado. Un agente jamás consume la prosa de otro; consume un objeto que ya pasó validación.
2. **No alucinar es requisito, no cortesía.** En farma regulado, inventar un dato clínico o sugerir un uso off-label es un incidente de compliance, no un bug menor. Por eso todo perfil y todo brief llevan `dataGaps` y `confidence` explícitos. El agente prefiere decir "no lo sé" antes que rellenar el hueco.
3. **Aprender de lo negativo, no solo de lo positivo.** No quiero un sistema que solo sepa recomendar la jugada ganadora. Quiero uno que también avise "ojo, en visitas parecidas a esta se perdió al médico cuando se hizo X". Eso obliga a que la captura de conocimiento y el análisis post-visita registren fracasos con la misma disciplina que los aciertos.
4. **El humano está en el bucle por diseño, no como parche.** El visitador es la fuente de verdad de última milla. La tool `ask_user` de la Parte 3 se generaliza aquí a un patrón de enriquecimiento humano del perfil y, también, de validación de qué caso negativo merece entrar al playbook.

**Sobre la escala:** 800 visitadores, decenas de miles de médicos, ~50 entrevistas de captura. El volumen real no está en lo conversacional sino en el batch de perfilado (miles de médicos de noche) y en el pico de briefs por la mañana (cientos de reps preparando su día casi a la vez). Eso me empuja a **procesamiento asíncrono orientado a eventos** para lo pesado y **request/response síncrono** solo para lo interactivo (el brief que el rep pide en el momento).

> **Nota — de dónde viene esto.** En la Parte 1.1 insistí en que con patrones tipo ReAct los bucles infinitos y las llamadas repetidas sin cambios son el gran riesgo de costo, y que hay que ponerles reglas y un corte claro. Ese mismo miedo al gasto sin techo es el que separa aquí "lo caro y batch" de "lo barato e interactivo": no dejo que nada pesado bloquee al visitador en tiempo real.

---

## 1. Arquitectura basada en agentes

### Cuántos agentes y por qué

Propongo **4 agentes de dominio + 1 orquestador**, con una regla simple: **un agente = una responsabilidad + un artefacto de salida con su propio schema.** No pongo más agentes porque cada uno extra es otra superficie de fallo, latencia y coste; y no pongo menos porque cada uno tiene un *ciclo de vida distinto* (batch nocturno vs. tiempo real) y fusionarlos sale peor en operación.


| #     | Agente                  | Responsabilidad única                                                                           | Entrada                                               | Salida (schema)                                               | Cadencia                             |
| ----- | ----------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------ |
| **A** | Captura de Conocimiento | Destilar las entrevistas de los top-50 en un playbook: lo que funciona **y** lo que no          | Transcripciones (+ retrospectivas de `DoctorProfile`) | `Playbook` (prácticas ganadoras + anti-patrones, etiquetados) | Batch, poco frecuente                |
| **B** | Perfilado de Médicos    | Convertir datos del CRM en un perfil accionable por médico                                      | CRM + histórico Rx                                    | `DoctorProfile` (versionado)                                  | Batch nocturno + refresco por evento |
| **C** | Preparación / Coaching  | Combinar perfil + playbook en un plan para la próxima visita: qué hacer **y qué evitar**        | `DoctorProfile` + `Playbook`                          | `VisitBrief`                                                  | Síncrono (a demanda del rep)         |
| **D** | Análisis post-visita    | Analizar la grabación, dar feedback al rep, emitir señales de perfil y detectar casos negativos | Grabación + `VisitBrief`                              | `VisitFeedback` + `ProfileSignals` + candidatos a anti-patrón | Asíncrono (tras la visita)           |
| **O** | Orquestador             | Enrutar, secuenciar, aplicar políticas (compliance, reintentos). No razona de dominio           | Eventos / peticiones                                  | —                                                             | Siempre                              |


**Por qué B y C están separados** aunque ambos "hablen del médico": B es pesado, cacheable, y puede correr de noche para miles de médicos; C es interactivo, sensible a la latencia y efímero (un brief sirve para una visita). Si los fusiono, tendría que regenerar el perfil completo en cada petición de brief — caro y lento. Separados, C lee un perfil ya cocinado y solo hace el trabajo ligero de combinar y personalizar.

**Por qué D alimenta a B pero no *es* B:** D produce *señales observadas* (el médico objetó por precio, se interesó por el estudio X), no el perfil final. B es el único dueño del `DoctorProfile` y decide cómo integrar esas señales. Un solo escritor por artefacto: así dos agentes nunca corrompen el mismo objeto.

**La novedad respecto al diseño obvio:** D no solo actualiza perfiles. Cuando detecta que una visita salió mal —el rep siguió el brief y aun así perdió al médico, o cayó en un patrón que ya sabemos que falla— **emite un candidato a anti-patrón** que, tras revisión humana, entra al playbook de A. Es un segundo bucle de aprendizaje, en retrospectiva, que convierte los fracasos reales en advertencias para el resto.

### Patrón de comunicación: orquestador + blackboard, dirigido por eventos

Consideré tres patrones puros antes de decidir:

- **Solo orquestador central (llamadas directas):** fácil de razonar, pero acopla a los agentes en el tiempo y no encaja con lo batch/asíncrono (el análisis post-visita no puede tener a nadie bloqueado varios minutos mientras transcribe).
- **Solo blackboard (memoria compartida):** desacopla bien, pero sin coordinador nadie garantiza el orden ("no generes el brief antes de que el perfil esté fresco") ni aplica el compliance de forma central.
- **Solo eventos (coreografía pura):** máximo desacople, pero la lógica de negocio se dispersa entre suscriptores y se vuelve imposible de auditar — y en un dominio regulado tengo que poder explicar *por qué* el sistema recomendó algo.

**Me quedo con un híbrido:** un **orquestador delgado** que aplica políticas y secuencia, sobre un **blackboard tipado** (stores de perfiles/playbook/briefs) del que los agentes leen y escriben, con un **bus de eventos** para disparar lo asíncrono. El orquestador no sabe de medicina; solo sabe de flujos, contratos, reintentos y guardarraíles de compliance. Así el dominio vive en los agentes y la coordinación fuera de ellos.

```mermaid
flowchart TB
    subgraph Fuentes
        TR[Entrevistas top-50<br/>transcripciones]
        CRM[(CRM + histórico Rx)]
        REC[Grabación de visita]
        VIS([Visitador])
    end

    ORQ{{Orquestador<br/>políticas · secuencia · compliance gate}}

    subgraph Agentes
        A[A · Captura de Conocimiento<br/>ganadoras + anti-patrones]
        B[B · Perfilado de Médicos]
        C[C · Preparación / Coaching]
        D[D · Análisis post-visita]
    end

    subgraph Blackboard [Memoria compartida · contratos tipados]
        PB[(Playbook store<br/>+ vector store)]
        DP[(Doctor Profile store<br/>versionado + vector store)]
        BR[(Visit Brief store<br/>corto plazo)]
    end

    BUS[[Bus de eventos]]

    TR --> A --> PB
    CRM --> B --> DP
    VIS -- pide brief --> ORQ --> C
    PB --> C
    DP --> C
    C --> BR --> VIS
    REC --> D
    BR -. contexto .-> D
    D -- VisitFeedback --> VIS
    D -- ProfileSignals --> BUS
    BUS -- evento: nuevas señales --> ORQ -. re-perfilar .-> B
    D -. candidato anti-patrón (retrospectiva) .-> A
    VIS -- ask_user / input manual --> B
    ORQ -. gate compliance .-> C
    ORQ -. gate compliance .-> D
```

**El flujo en una frase:** A cocina el playbook con lo que funciona y lo que no (raro); B mantiene los perfiles (nocturno + por evento); cuando el rep pide preparación, el orquestador invoca a C, que combina perfil + playbook en un brief que dice qué hacer y qué evitar; tras la visita, D analiza la grabación, devuelve feedback, emite señales que re-perfilan al médico en B y —si el caso lo merece— manda una retrospectiva negativa de vuelta a A. Dos bucles de aprendizaje cerrados: uno sobre el médico, otro sobre el playbook.

> **Nota — de dónde viene esto.** En la Parte 1.2 planteé usar un LLM más barato y rápido como capa previa para clasificar y ahorrar llamadas al modelo caro. Ese es exactamente el rol que le doy al orquestador cuando decide a qué agente enrutar un evento: no necesita razonamiento de frontera para saber que "llegó una grabación → esto es para D". Clasificar barato, ejecutar caro solo cuando toca.

---

## 2. Tools por agente

Convención heredada de la Parte 3: toda tool devuelve un `ToolResult { status: "ok" | "empty" | "error", data?, error? }` y **nunca lanza** hacia el agente. Un `empty`/`error` se convierte en `dataGaps`, no en una alucinación. Los `save_*` validan contra schema antes de persistir.

> **Nota — de dónde viene esto.** Es literalmente lo que arreglé en la Parte 2: tools que nunca revientan al orquestador, validación de args antes de ejecutar, y el error devuelto como resultado para que el modelo se autocorrija. La "frontera de confianza" es la validación, no la buena fe del modelo.

### Agente A — Captura de Conocimiento (aciertos **y** fracasos)

Esta es la parte que más ajusté. La entrevista de un top-50 no se destila solo en "buenas prácticas": se destila en **prácticas ganadoras** y **anti-patrones** (qué salió mal y por qué). Ambos se etiquetan por especialidad, tipo de objeción y contexto, para que C recupere lo relevante y no un batiburrillo.


| Tool                                          | Input                      | Output           | Descripción                                                                                           |
| --------------------------------------------- | -------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------- |
| `list_interviews(filter?)`                    | `{ repIds?, since? }`      | `InterviewRef[]` | Lista las entrevistas disponibles de los top-50.                                                      |
| `get_transcript(interviewId)`                 | `{ interviewId }`          | `Transcript`     | Transcripción con timestamps y hablante.                                                              |
| `extract_practices(transcript, taxonomy)`     | `{ transcript, taxonomy }` | `Practice[]`     | Extrae tácticas **ganadoras** etiquetadas (apertura, objeción→respuesta, cierre).                     |
| `extract_failure_modes(transcript, taxonomy)` | `{ transcript, taxonomy }` | `AntiPattern[]`  | Extrae los **fracasos en retrospectiva**: qué se hizo, qué disparó la pérdida, qué se haría distinto. |
| `dedupe_and_cluster(items)`                   | `{ items }`                | `Cluster[]`      | Agrupa prácticas y anti-patrones equivalentes de varios reps para no sobre-representar a uno solo.    |
| `save_playbook(playbook)`                     | `{ Playbook }`             | `void`           | Valida y persiste el playbook versionado + indexa en el vector store.                                 |


Las entrevistas son el alimento **principal** de las recomendaciones y del coaching. El playbook que sale de aquí es lo que C lee para preparar cada visita; el resto del sistema (perfiles, señales) lo personaliza, pero el "cómo se vende y cómo se pierde" nace en estas 50 conversaciones.

### Agente B — Perfilado de Médicos


| Tool                                               | Input                         | Output          | Descripción                                                                      |
| -------------------------------------------------- | ----------------------------- | --------------- | -------------------------------------------------------------------------------- |
| `query_crm(doctorId)`                              | `{ doctorId }`                | `DoctorRecord`  | Datos maestros: especialidad, centro, visitas previas, notas.                    |
| `get_prescription_history(doctorId)`               | `{ doctorId, monthsBack? }`   | `Rx[]`          | Histórico de prescripción agregado (respetando privacidad/regulación).           |
| `get_visit_history(doctorId)`                      | `{ doctorId }`                | `VisitLog[]`    | Visitas anteriores y sus resultados/feedback.                                    |
| `get_public_sources(name, specialty)`              | `{ name, specialty, region }` | `PublicFacts[]` | Fuentes públicas (colegio de médicos, publicaciones) — sobre todo en cold-start. |
| `compute_profile(record, rx, visits, publicFacts)` | `{...}`                       | `DoctorProfile` | Sintetiza el perfil accionable con `confidence` y `dataGaps`.                    |
| `save_profile(profile)`                            | `{ DoctorProfile }`           | `{ version }`   | Valida, versiona y persiste; indexa el resumen en el vector store.               |
| `ask_user(question)`                               | `{ question, doctorId }`      | `{ answer }`    | Human-in-the-loop: le pide al rep que rellene huecos del perfil (§4).            |


### Agente C — Preparación / Coaching

C prepara la visita con dos caras: el **plan** (objetivo, ángulos, next best action) y las **trampas conocidas** (los anti-patrones que aplican a este médico/contexto, para que el rep no repita un error ajeno).


| Tool                                                                   | Input                           | Output                            | Descripción                                                                                              |
| ---------------------------------------------------------------------- | ------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `get_profile(doctorId)`                                                | `{ doctorId }`                  | `DoctorProfile`                   | Lee el perfil vigente; rechaza si está `stale` o corrupto (§3).                                          |
| `search_playbook(specialty, context)`                                  | `{ specialty, context, topK? }` | `{ practices[], antiPatterns[] }` | Recuperación semántica de lo relevante — devuelve **ganadoras y anti-patrones**.                         |
| `get_product_facts(productId)`                                         | `{ productId }`                 | `ApprovedClaims`                  | **Solo** claims aprobados/on-label — fuente de verdad regulatoria.                                       |
| `check_compliance(draftBrief)`                                         | `{ draftBrief }`                | `{ ok, violations[] }`            | Verifica que ninguna recomendación implique un claim off-label.                                          |
| `generate_visit_brief(profile, practices, antiPatterns, productFacts)` | `{...}`                         | `VisitBrief`                      | Produce el brief: objetivo, ángulos, objeciones probables y respuesta, **qué evitar**, next best action. |
| `save_brief(brief)`                                                    | `{ VisitBrief }`                | `void`                            | Persiste el brief de corto plazo (TTL) para que D lo use como contexto.                                  |


### Agente D — Análisis post-visita


| Tool                               | Input                     | Output                 | Descripción                                                                             |
| ---------------------------------- | ------------------------- | ---------------------- | --------------------------------------------------------------------------------------- |
| `transcribe_audio(recordingUrl)`   | `{ recordingUrl, lang? }` | `Transcript`           | Transcribe con diarización; devuelve `confidence` por segmento.                         |
| `get_brief(visitId)`               | `{ visitId }`             | `VisitBrief`           | Recupera lo que se recomendó, para evaluar si se siguió.                                |
| `analyze_visit(transcript, brief)` | `{ transcript, brief }`   | `VisitAnalysis`        | Detecta objeciones, adherencia al brief, momentos clave, sentiment.                     |
| `check_compliance(transcript)`     | `{ transcript }`          | `{ ok, violations[] }` | Marca si el rep dijo algo off-label — señal para formación/compliance.                  |
| `detect_anti_pattern(analysis)`    | `{ analysis }`            | `AntiPatternHit[]`     | ¿La visita cayó en un fracaso conocido, o descubrió uno nuevo?                          |
| `generate_feedback(analysis)`      | `{ analysis }`            | `VisitFeedback`        | Feedback accionable y respetuoso para el rep (incluye qué evitar la próxima).           |
| `emit_profile_signals(analysis)`   | `{ analysis, doctorId }`  | `void`                 | Publica `ProfileSignals` en el bus para que B actualice el perfil.                      |
| `emit_practice_candidate(hit)`     | `{ hit, visitId }`        | `void`                 | Manda un candidato a anti-patrón a la cola de revisión de A (cierra el bucle negativo). |


### Orquestador — tools transversales


| Tool                                   | Input       | Output              | Descripción                                                                |
| -------------------------------------- | ----------- | ------------------- | -------------------------------------------------------------------------- |
| `route_event(event)`                   | `{ event }` | `void`              | Enruta eventos del bus al agente que toca.                                 |
| `enforce_policy(action, context)`      | `{...}`     | `{ allow, reason }` | Gate central de compliance/PII antes de que un artefacto llegue al humano. |
| `schedule_reprofile(doctorId, reason)` | `{...}`     | `void`              | Encola un re-perfilado (por señales nuevas o perfil `stale`).              |


---

## 3. Memoria compartida entre agentes

### El blackboard: tres stores con roles distintos

```
┌──────────────────────────────────────────────────────────────────────┐
│                        BLACKBOARD (memoria compartida)                 │
│                                                                        │
│  ┌───────────────────┐  ┌───────────────────┐  ┌───────────────────┐  │
│  │  Playbook Store   │  │  DoctorProfile    │  │  VisitBrief Store │  │
│  │  ganadoras +      │  │  Store            │  │  (corto plazo,    │  │
│  │  anti-patrones    │  │  (largo plazo,    │  │   TTL por visita) │  │
│  │  (largo plazo)    │  │   versionado)     │  │                   │  │
│  │                   │  │                   │  │                   │  │
│  │  Escritor: A      │  │  Escritor: B      │  │  Escritor: C      │  │
│  │  Lectores: C      │  │  Lectores: C, D   │  │  Lectores: D      │  │
│  └─────────┬─────────┘  └─────────┬─────────┘  └───────────────────┘  │
│            │                      │                                    │
│      ┌─────▼──────────────────────▼─────┐                             │
│      │   Vector store (embeddings)      │  ← recuperación semántica:  │
│      │   prácticas + resúmenes perfil   │    search_playbook, buscar  │
│      └──────────────────────────────────┘    médicos análogos        │
└──────────────────────────────────────────────────────────────────────┘
```

Cada artefacto vive en una **BD estructurada** (source of truth, con schema y versión) y su representación textual se **indexa en un vector store** para buscar por similitud, no por match exacto (`search_playbook(specialty, context)` recupera prácticas parecidas, no un `LIKE`). La BD manda; el vector store es un índice derivado y reconstruible.

> **Nota — de dónde viene esto.** En la Parte 1.3 argumenté que prefiero una base vectorial con lo relevante (id, caso, soluciones ya ofrecidas, metadata útil) antes que comprimir la conversación en un `.md`, porque comprimir no discrimina y tira información vital. Aplico la misma tesis: el histórico completo se guarda estructurado para auditoría, pero lo que *alimenta* a los agentes es el índice vectorial de lo que de verdad importa. No comprimo; indexo lo relevante.

### Contratos tipados, no texto libre

El `DoctorProfile` es un schema validado, exactamente como el `Dossier` de la Parte 3:

```
DoctorProfile {
  doctorId: string
  version: int                       // monotónica
  updatedAt: timestamp
  specialty: string
  prescribingBehavior: {...}         // patrones agregados, con fuente
  communicationStyle: enum           // "basado en evidencia" | "pragmático" | ...
  knownObjections: Objection[]       // cada una con su evidencia (visita/fuente)
  interests: string[]
  nextBestActions: Action[]
  confidence: 0..1                   // ← baja en cold-start
  dataGaps: string[]                 // ← lo que NO se sabe, explícito
  provenance: SourceRef[]            // de dónde viene cada bloque
  status: "fresh" | "stale" | "provisional" | "quarantined"
}
```

Y el `Playbook` lleva las dos caras del conocimiento, que es lo que hace que el coaching no sea solo optimista:

```
Playbook {
  version: int
  winningPractices: Practice[]       // qué funciona, etiquetado por especialidad/objeción/contexto
  antiPatterns: AntiPattern[]        // qué falló, con el disparador de la pérdida y la alternativa
  ...
}
AntiPattern {
  situation: string                  // p.ej. "médico basado en evidencia, se empuja precio pronto"
  whatWentWrong: string
  trigger: string                    // qué disparó la pérdida
  betterMove: string                 // qué hacer en su lugar
  evidence: SourceRef[]              // entrevista o visita real de la que salió
  confidence: 0..1
}
```

`confidence`, `dataGaps` y `provenance` no son adornos: son lo que le permite a C decidir cuánto fiarse y qué NO afirmar ante el médico. Un claim sin evidencia va a `dataGaps`, nunca se inventa — misma disciplina anti-alucinación que la Parte 3. Y un anti-patrón siempre trae su `evidence`: no advierto "no hagas X" porque suene prudente, sino porque hay una visita o entrevista real donde X salió mal.

### Trade-offs que gestiono a propósito

**Consistencia vs. frescura.** El perfil se cocina en batch nocturno (consistente, barato), pero una visita de hoy puede generar señales relevantes ya. Lo resuelvo así: el perfil batch es la base; las `ProfileSignals` de D disparan un re-perfilado incremental por evento. Mientras tanto, C lee el `updatedAt` y el `status`; si el perfil pasa cierto umbral de antigüedad se marca `stale` y el brief lo advierte ("perfil de hace 40 días, puede haber cambiado").

**Corto plazo (una visita) vs. largo plazo (histórico del médico).** Stores separados a propósito. El `VisitBrief` es memoria de trabajo con TTL: vale para *esta* visita y se puede tirar. El `DoctorProfile` es memoria de largo plazo que se acumula. Si los mezclo, contamino el histórico con el ruido de una sola visita; separados, B decide qué señal merece entrar al perfil permanente.

**Que ningún agente consuma un perfil obsoleto o corrupto.** Tres guardarraíles:

1. **Un solo escritor por artefacto.** B es el único que escribe `DoctorProfile`; D solo *propone* señales. Se acabaron las escrituras concurrentes que corrompen.
2. **Versionado + escritura atómica.** `save_profile` incrementa `version` y escribe atómico. C siempre lee la última versión consistente, nunca una a medio escribir. Optimistic locking si dos re-perfilados compiten.
3. **Validación en lectura, no solo en escritura.** `get_profile` revalida schema y `status`. Si no valida (corrupción) → `quarantined` y C **rehúsa** generar el brief con él, cayendo al flujo cold-start (§4) en vez de propagar basura. Un perfil `stale` no bloquea, pero avisa. Es el equivalente al `submit_dossier` que rechaza payloads inválidos: **la validación es la frontera de confianza.**

---

## 4. Fallback cuando el CRM no tiene datos de un médico nuevo (cold-start)

Este es el mismo patrón de **escalada de fallback + `dataGaps` explícitos + `ask_user`** que ya implementé en la Parte 3, aplicado al perfilado. La coherencia es intencional: un médico nuevo sin ficha en el CRM es a este sistema lo que una empresa desconocida (`empty` en `get_company_data`) era al agente de prospección — no se inventa, se escala y se marca el hueco.

```mermaid
flowchart TD
    START([Petición de perfil para médico nuevo]) --> Q1{query_crm<br/>tiene datos?}
    Q1 -- ok --> NORMAL[Perfilado normal · confidence alto]
    Q1 -- empty --> COLD[Modo cold-start]

    COLD --> PUB{get_public_sources<br/>colegio médicos, publicaciones,<br/>especialidad?}
    PUB -- ok --> PROV[Perfil PROVISIONAL<br/>status: provisional<br/>confidence bajo<br/>dataGaps poblado]
    PUB -- empty --> SKELETON[Perfil esqueleto<br/>solo especialidad/región<br/>confidence muy bajo]

    PROV --> ASK[ask_user al visitador:<br/>preguntas dirigidas a los dataGaps]
    SKELETON --> ASK
    ASK -- responde --> ENRICH[Enriquecer perfil<br/>subir confidence<br/>marcar provenance: rep]
    ASK -- no responde --> DELIVER
    ENRICH --> DELIVER[Guardar perfil provisional<br/>brief lo usa CON aviso de baja confianza]
    NORMAL --> DELIVER

    DELIVER --> NEXT[Próxima visita:<br/>D emite señales reales →<br/>B convierte provisional en fresh]
```

**Paso a paso, y por qué en ese orden:**

1. **Detección.** `query_crm` devuelve `empty`, no `error` — el médico existe pero no tenemos su ficha. B entra en cold-start en vez de fallar.
2. **Fuentes públicas.** `get_public_sources` prueba colegios de médicos, publicaciones, especialidad y centro. Lo que encuentra se marca `provenance: "public"` con confianza moderada; lo que no, va a `dataGaps`.
3. **Perfil provisional, baja confianza.** B emite un `DoctorProfile` con `status: "provisional"`, `confidence` bajo y `dataGaps` honesto. C lo sabe leer: genera un brief más conservador y avisa al rep de que es preliminar. Nunca presenta una conjetura como hecho.
4. **Human-in-the-loop dirigido.** Aquí entra `ask_user`, la misma tool de la Parte 3 pero generalizada. No pregunto en abierto: pregunto *exactamente por los `dataGaps`* — "¿este médico prescribe genéricos por defecto? ¿qué le importó en visitas de la competencia?". Las respuestas suben `confidence` y quedan con `provenance: "rep"`.
5. **Aprendizaje para la próxima.** El input manual se persiste. Tras la primera visita real, D emite señales y B promueve el perfil de `provisional` a `fresh`. El sistema mejora con el uso, sin volver a molestar al rep por lo mismo.

**Por qué así y no de otra forma:** la alternativa perezosa —dejar que el LLM "rellene" un perfil plausible desde la especialidad— es justo la alucinación que este dominio no tolera. Marcar `dataGaps`, escalar a fuentes públicas y luego al humano es más lento, pero es la única versión defendible ante compliance. Misma tesis que la Parte 3: *un perfil parcial y honesto vale más que uno completo e inventado.*

---

## 5. Métricas de NEGOCIO (no de ML)

El sistema se justifica por resultado comercial, no por el F1-score de un modelo. Las agrupo por la pregunta que responden.

### ¿Vende más? (el norte)

- **Conversión / tasa de prescripción post-visita: asistidas vs. control.** La métrica cabecera. Médicos visitados con brief del sistema frente a un grupo de control sin él.
- **Uplift en share of voice / cuota de Rx** del producto en los médicos cubiertos vs. no cubiertos.
- **Correlación entre recomendaciones seguidas y resultado.** Cruzar la adherencia al brief (que mide D) con la evolución de prescripción. Si seguir el brief no mueve la aguja, el playbook no sirve — y necesito saberlo.

### ¿Se usa? (adopción — un sistema que nadie usa no tiene ROI)

- **% de reps que consultan el brief antes de la visita** (de los 800).
- **% de recomendaciones efectivamente aplicadas** (D lo mide desde la grabación: propuesto vs. hecho).
- **Retención de uso a 30/90 días:** ¿lo siguen usando o fue novedad?

### ¿Ahorra esfuerzo y acelera? (eficiencia)

- **Tiempo de preparación por visita** antes vs. después (minutos × 800 reps × visitas/día = horas comerciales liberadas).
- **Cobertura: % de médicos con perfil accionable** (`confidence` sobre el umbral) del total del territorio.
- **Reducción de la rampa de nuevos reps:** semanas hasta el rendimiento medio, con el sistema vs. la cohorte histórica. Aquí el playbook de los top-50 debería brillar: codifica en semanas lo que antes tomaba meses de campo.

### ¿Aprende de los errores? (la métrica que casi nadie pone)

- **Anti-patrones evitados:** de las visitas donde el brief advirtió de una trampa conocida, ¿en cuántas el rep NO cayó vs. la base histórica? Mide directamente el valor del aprendizaje negativo.
- **Ritmo de descubrimiento de anti-patrones nuevos** desde visitas reales (vía D), y cuántos sobreviven la revisión humana. Un playbook que solo crece en "ganadoras" está ciego a la mitad de la realidad.

### ¿Confía el usuario? (calidad percibida)

- **Rating de utilidad del brief** por el rep (simple + comentario) y **tasa de override** (cuántas veces ignora la recomendación — alarma temprana de desalineación).
- **Precisión percibida del perfil:** el rep marca si "acertó" tras la visita real.

### Atribución causal: lo que hace creíble todo lo anterior

Ninguna de estas métricas prueba nada sin **grupo de control / A-B**. Las ventas suben y bajan por estacionalidad, formulario, competencia, precio. Sin un grupo comparable que *no* use el sistema, cualquier subida se puede achacar a la suerte. Propongo:

- **Aleatorización por territorio o por médico** (cuidando la contaminación: el mismo rep usando el sistema para unos médicos y no otros sesga; mejor split por rep o por región).
- **Ventana pre/post** con línea base y **holdout permanente** de un % de médicos para medir el uplift en continuo.
- Reportar el uplift **con intervalo de confianza**, no un número pelado. Un senior honesto dice "+3–7% con 90% de confianza", no "+5%".

> **Nota — de dónde viene esto.** En la Parte 1.4 propuse un agente que vigila los logs de las iteraciones y los compara contra umbrales de "bueno/crítico", y que dispara alertas detalladas cuando una variable se sale de rango. Eso es exactamente lo que necesito aquí para operar: un observador que cruce en continuo adopción, override y coste por brief contra sus umbrales, y avise antes de que un problema se note en las ventas. La medición de negocio es el *qué*; ese observador es el *cómo lo vigilo día a día*.

---

## 6. Qué puede ir mal (riesgos)

Un diseño sin esta sección es marketing. Los riesgos reales, con su mitigación:


| Riesgo                                  | Por qué es grave                                                                                                                      | Mitigación en el diseño                                                                                                                                                                                                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Compliance / claims off-label**       | Lo que se le puede decir a un médico está regulado. Que el sistema sugiera un uso no aprobado es un incidente regulatorio, no un bug. | `get_product_facts` devuelve **solo claims on-label aprobados**; `check_compliance` corre en C (antes de entregar el brief) y en D (detecta si el rep dijo algo off-label). Gate central en el orquestador: nada llega al humano sin pasar el filtro.                                     |
| **Privacidad del médico (GDPR)**        | Perfilar personas con histórico de prescripción es dato sensible.                                                                     | Minimización (solo lo necesario para la visita), agregación del histórico Rx donde la ley lo exija, base legal y consentimiento, retención con TTL, `provenance` para borrar/auditar por fuente, y rectificación sobre un `DoctorProfile` versionado.                                     |
| **Alucinaciones clínicas**              | Inventar un dato en un brief puede llevar al rep a un mensaje falso ante un médico.                                                   | Todo claim traza a `provenance`; lo no sustentado va a `dataGaps`, nunca se rellena (patrón Parte 3). `confidence` explícito. Briefs sobre perfiles `provisional`/`stale` salen marcados como preliminares.                                                                               |
| **Sesgo del playbook hacia los top-50** | Lo que funciona para un rep estrella puede no generalizar — y sobre-ajustar a su estilo empobrece la diversidad.                      | A hace dedup y clustering (no sobre-pesa a un rep ruidoso); prácticas y anti-patrones etiquetados por especialidad/contexto, y `search_playbook` recupera solo lo relevante; A-B para ver si el playbook mueve la conversión, y podar lo que no. Revisión humana periódica.               |
| **Anti-patrones mal generalizados**     | Un fracaso de un caso puntual convertido en regla universal frenaría jugadas que sí funcionan en otro contexto.                       | Un anti-patrón solo entra al playbook tras **revisión humana** y con `evidence`; se etiqueta por contexto y lleva `confidence`; C lo presenta como advertencia contextual, no como prohibición absoluta. Se mide vía A-B igual que las ganadoras.                                         |
| **Calidad de transcripción/grabación**  | Todo el análisis post-visita depende de `transcribe_audio`. Audio malo → feedback y señales basura → contamina perfil y playbook.     | `transcribe_audio` da `confidence` por segmento; D descarta o degrada lo de baja confianza y lo refleja en `dataGaps`. Señales de baja confianza NO promueven un perfil a `fresh` ni generan un anti-patrón. Bajo cierto umbral, D emite feedback conservador y no toca nada persistente. |
| **Deriva / perfiles obsoletos**         | Un médico cambia de centro o de línea de prescripción; un perfil viejo engaña.                                                        | `status: stale` por antigüedad, re-perfilado por evento desde señales de D, y aviso explícito en el brief.                                                                                                                                                                                |
| **Dependencia y adopción**              | El sistema puede fallar, o el rep desconfiar y dejar de usarlo.                                                                       | Todas las tools degradan, nunca crashean (patrón Parte 3): un brief sin perfil fresco sale en cold-start en vez de fallar. La `tasa de override` es mi termómetro de confianza.                                                                                                           |


---

## 7. Resumen

Cuatro agentes con responsabilidad y artefacto únicos, coordinados por un orquestador delgado sobre un blackboard tipado y un bus de eventos: batch para lo pesado (playbook, perfiles), síncrono para lo interactivo (briefs) y asíncrono para lo post-visita. Los contratos son schemas validados y versionados, no texto; `confidence` y `dataGaps` son ciudadanos de primera clase; el humano cierra los huecos vía `ask_user`.

Lo que más me importa que quede claro: el sistema tiene **dos bucles de aprendizaje**, no uno. El obvio actualiza el perfil de cada médico con lo que pasa en sus visitas. El menos obvio, y para mí el más valioso, toma los fracasos reales —en retrospectiva— y los convierte en anti-patrones que previenen al resto de los 800 visitadores. Aprender de lo que no funcionó es tan parte del diseño como recomendar lo que sí. El cold-start, el anti-alucinación y la escalada de fallback son **el mismo patrón que ya demostré en la Parte 3**, subido de escala. Y el éxito se mide con negocio y grupo de control, no con métricas de modelo — porque en un laboratorio farmacéutico, lo que no es atribuible y compliant, no cuenta.