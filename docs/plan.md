# mybooks — plan de implementación del PoC

Fecha: 2026-10-26 · Alcance: PoC de un libro · Estado: para ejecutar

---

## 0. Decisiones ya cerradas

No se reabren en la implementación.

1. **El producto es el estado de conocimiento por capítulo**, no un glosario. Si el estado es correcto, la UI es barata. Si es incorrecto, no hay producto.
2. **Pipeline capítulo a capítulo, en orden, sin contexto del libro completo.** El capítulo N ve 1..N. Es una invariante de arquitectura, no un prompt.
3. **Dos etapas separadas.** Descubrimiento (modelo que propone) y resolución/relevancia (modelo de decisión que clasifica sobre un conjunto cerrado). No son el mismo modelo ni el mismo trabajo.
4. **El modelo propone, el verificador decide.** Todo nombre o cita tiene que existir literalmente en el capítulo.
5. **Canon y lector separados.** Lo generado y lo que escribe el usuario viven en tablas distintas y se muestran distintos. El sistema nunca pisa una nota del usuario.
6. **Procesamiento en la PC** (RTX 5070 12GB). El teléfono es cliente. Nada de on-device: el iPhone 15 base no tiene Apple Intelligence.
7. Fuera del PoC: UI, rachas, gamificación, Tauri, sync, iOS nativo.

---

## 1. Objetivo y criterio de fracaso

**Objetivo:** dado un EPUB sin DRM y un número de capítulo, emitir el estado de la leyenda hasta ese capítulo, en JSON, con cada dato trazable a una cita del texto.

**Test que falsifica la idea (antes de escribir una línea de UI):**

Un capítulo de una novela en castellano donde un personaje secundario aparece con epíteto ("el hombre del abrigo gris") **antes** de ser nombrado, y donde haya dos personajes con nombres parecidos.

Pasa si:

- ≥ 80% de los personajes realmente presentes ese capítulo quedan detectados.
- 0 nombres inventados (todo nombre tiene span verificado).
- 0 fusiones falsas entre los dos personajes parecidos.
- El epíteto queda registrado como mención del mismo personaje **solo** cuando el libro lo confirma; si no se puede confirmar todavía, queda como entidad separada marcada `unresolved`. Eso es un resultado válido, no un error.

Si falla, se para y se replantea el producto. No se sigue con la UI "mientras tanto".

---

## 2. Modelo de datos

SQLite. Sin ORM. El grafo es temporal: **cada hecho sabe en qué capítulo se reveló**, y eso es lo que hace posible el firewall de spoilers.

```sql
PRAGMA journal_mode = WAL;

CREATE TABLE book (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT,
  epub_sha256 TEXT UNIQUE NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE chapter (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES book(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,          -- 1-based, orden de lectura
  title TEXT,
  text TEXT NOT NULL,
  token_count INTEGER,
  processed_at INTEGER,          -- NULL = todavía no procesado
  UNIQUE (book_id, idx)
);

-- Entidades del canon. first_seen_chapter es el firewall: nunca se muestra
-- una entidad cuyo first_seen_chapter > capítulo del lector.
CREATE TABLE entity (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES book(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('person','place','org','object','concept')),
  canonical_name TEXT,           -- NULL mientras no se nombre en el texto
  first_seen_chapter INTEGER NOT NULL,
  last_seen_chapter INTEGER NOT NULL,
  unresolved INTEGER NOT NULL DEFAULT 0   -- 1 = candidato sin confirmar
);

-- Cada aparición textual. offset sobre chapter.text, post-normalización reversible.
CREATE TABLE mention (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  chapter_id TEXT NOT NULL REFERENCES chapter(id) ON DELETE CASCADE,
  surface TEXT NOT NULL,         -- "el hombre del abrigo gris"
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  confidence REAL,
  UNIQUE (chapter_id, start_offset, surface)
);

CREATE TABLE fact (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES book(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  chapter_id TEXT NOT NULL REFERENCES chapter(id),   -- donde se REVELA
  kind TEXT NOT NULL CHECK (kind IN ('attribute','action','relation')),
  predicate TEXT NOT NULL,
  object_entity_id TEXT REFERENCES entity(id),
  value TEXT,
  quote TEXT NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'canon' CHECK (status IN ('canon','rejected'))
);

CREATE INDEX idx_fact_chapter ON fact (book_id, chapter_id);
CREATE INDEX idx_mention_chapter ON mention (chapter_id);

-- Lo del lector. Tabla aparte, intocable por el pipeline.
CREATE TABLE annotation (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES book(id) ON DELETE CASCADE,
  entity_id TEXT REFERENCES entity(id),   -- NULL = nota suelta de capítulo
  chapter_id INTEGER,                     -- capítulo del lector al escribirla
  body TEXT NOT NULL,
  color TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE tag (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  entity_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('user','pipeline')),
  UNIQUE (entity_id, label, source)
);
```

**Regla de consulta de la vista de lector:** todo SELECT que arme la leyenda filtra por `first_seen_chapter <= :readerChapter`. Si ese filtro falta en una sola query, hay spoiler. Va como helper único, no repetido a mano.

---

## 3. Pipeline

### Etapa 0 — Ingesta

EPUB sin DRM → capítulos en orden de spine. Extraer texto plano con `epub2`/`fflate`, guardar `idx` desde 1. Los front matter, dedicatorias y apéndices se marcan `kind='skip'` y no se procesan.

### Etapa 1 — Descubrimiento (modelo local, por capítulo)

Entrada: `text` del capítulo + lista compacta de entidades conocidas (`id`, `canonical_name`, alias vistos).
Salida: JSON forzado por gramática (GBNF en llama.cpp), nunca texto libre.

```json
{
  "candidates": [
    {
      "surface": "el hombre del abrigo gris",
      "kind": "person",
      "quote": "el hombre del abrigo gris se sentó de espaldas",
      "declared_name": null,
      "notes": "sin nombre todavía"
    }
  ],
  "facts": [
    {
      "subject_surface": "el hombre del abrigo gris",
      "kind": "action",
      "predicate": "paga",
      "object_surface": null,
      "value": "la cuenta de Marcos",
      "quote": "pagó la cuenta de Marcos sin decir nada"
    }
  ]
}
```

**Verificación obligatoria de cada `surface` y cada `quote`:** normalizar (NFKC, colapsar espacios, quitar acentos) y exigir que el span exista como substring del capítulo normalizado. Si no existe, se descarta el candidato entero. Nada entra al grafo sin span verificado.

### Etapa 2 — Resolución y relevancia (modelo de decisión)

Para cada candidato verificado, preguntas acotadas contra el estado actual:

```json
{
  "state": "entidades conocidas (id + nombre + alias) comprimidas",
  "questions": [
    {
      "id": "q1",
      "kind": "choice",
      "prompt": "¿A cuál entidad conocida corresponde 'el hombre del abrigo gris'?",
      "options": ["p_004", "p_011", "none"]
    },
    {
      "id": "q2",
      "kind": "noul",
      "prompt": "¿Este hecho aporta información nueva sobre p_004?"
    },
    {
      "id": "q3",
      "kind": "score",
      "prompt": "¿Cuánto revela este fragmento sobre la trama futura?",
      "options": ["0", "1", "2", "3"]
    }
  ]
}
```

Reglas de decisión, en código, no en el prompt:

- `q1` con `none` ganador o margen < umbral → entidad nueva, `unresolved = 1`.
- `q1` con dos opciones separadas por menos de 0.15 → **no se fusiona**. Queda como nueva entidad `unresolved`, con `potential_match` guardado para revisión.
- `q3` alto → el hecho se guarda pero se marca para revisión; los hechos con `q3` máximo no se muestran nunca en la leyenda, solo se usan internamente.
- `q2` bajo → el hecho no entra (evita el ruido de "respiró, caminó, miró").

### Etapa 3 — Compresión del grafo

Nunca se reenvía el texto de capítulos anteriores. Por capítulo se genera un resumen estructurado y se recalculan los resúmenes por entidad:

```json
{
  "chapter": 7,
  "summary": "Una frase objetiva de lo que pasa, sin interpretación.",
  "entities_changed": [
    {
      "id": "p_004",
      "delta": "queda enfrentado con p_011",
      "basis": ["f_118", "f_121"]
    }
  ]
}
```

El contexto de la etapa 1 es: capítulo actual + `entity` compacta + `entity.summary` (≤ 60 palabras por entidad) + alias. Presupuesto duro: **6.000 tokens** de contexto extra. Si el grafo crece por encima, se comprime más el resumen, no se recorta el capítulo.

**Propagación de error:** si se corrige una mención en el capítulo 3, se recalculan hacia adelante los resúmenes de las entidades afectadas, en orden, hasta el último capítulo procesado. Se implementa como `rebuildFrom(chapterIdx)` desde el día uno, aunque en el PoC se dispare a mano.

---

## 4. Presupuesto de cómputo (12 GB VRAM)

Medido, no estimado. KV cache a q8_0 con flash attention:

| modelo     | pesos Q4 | KV/token | contexto máx | total a 8k de contexto |
| ---------- | -------- | -------- | ------------ | ---------------------- |
| Qwen3-14B  | 8.5 GB   | 160 KB   | 38k          | **9.7 GB**             |
| Qwen3-8B   | 5.0 GB   | 144 KB   | 93k          | 6.2 GB                 |
| Gemma3-12B | 7.3 GB   | 384 KB   | 22k          | 9.4 GB                 |

**Elegido: Qwen3-14B Q4_K_M, `--ctx 16384 --cache-type-k q8_0 --cache-type-v q8_0 -ngl 99`.** Entra con margen y 16k cubren de sobra un capítulo de 5.4k tokens más leyenda y gramática.

Un capítulo promedio (3.500 palabras en castellano) son ~5.425 tokens. Una novela de 400 páginas son ~34 capítulos y ~184k tokens de texto. Es decir: el procesamiento completo de un libro corre **local y gratis**, en el orden de minutos.

Stage 2 por API, si se usa el servicio hospedado a USD 0.24/MTok:

- solo leyenda comprimida (3k tok/capítulo): **USD 0.025 por novela**
- leyenda + capítulo entero (8.4k tok/capítulo): **USD 0.069 por novela**
- 1.000 novelas: **USD 69**

El costo no es una variable del producto. La calidad de la extracción sí.

---

## 5. Verificador de spans

Módulo independiente, sin modelo, con tests propios. Es la pieza que sostiene la promesa de "no inventa".

```
normalize(s):
  NFKC → minúsculas → NFD sin diacríticos → colapsar [ \t\n]+ a ' ' → trim
  devuelve (texto_normalizado, mapa de índices al original)

verify(surface, chapterText) -> {ok, start, end} | {ok: false}
  n = normalize(chapterText)
  i = n.indexOf(normalize(surface))
  si i < 0 → false
  start/end = mapa[i], mapa[i + len]
```

Casos que los tests tienen que cubrir: comillas curvas, raya de diálogo, guion de corte a fin de línea, `ñ` y diéresis, espacios múltiples, mayúsculas al inicio de oración, y el mismo nombre en dos capítulos con distinto casing.

---

## 6. Harness de evaluación

Sin esto no se sabe si el sistema sirve, y "parece andar" no es un dato.

**Set etiquetado a mano**, 3 capítulos de una novela en castellano, formato JSONL por capítulo:

```json
{
  "chapter": 3,
  "people": [
    { "name": "Marcos", "aliases": ["el flaco"], "spans": [[412, 418]] }
  ],
  "facts_expected": 7,
  "hard_cases": ["epiteto sin nombre", "dos personajes con nombre parecido"]
}
```

**Métricas por corrida:**

| métrica                | cómo se mide                                                           | umbral del PoC        |
| ---------------------- | ---------------------------------------------------------------------- | --------------------- |
| recall de personajes   | detectados / etiquetados                                               | ≥ 0.80                |
| precisión de nombre    | nombres sin span verificado / nombres emitidos                         | **0** inventados      |
| fusión falsa           | entidades etiquetadas distintas que el pipeline unió                   | **0**                 |
| alias sin resolver     | epítetos que quedaron `unresolved`                                     | informativo, no falla |
| hechos con cita válida | facts verificados / facts emitidos                                     | ≥ 0.90                |
| fuga de spoiler        | entidades o hechos con `first_seen_chapter` > N visibles en la vista N | **0**                 |
| estabilidad            | misma entrada, 3 corridas, mismo grafo                                 | idéntico o ±1 mención |

La fuga de spoiler se testea con una query de integración que arma la leyenda en cada capítulo y verifica el filtro, no mirando la UI.

---

## 7. Fases

| fase | qué entrega                                  | criterio de salida                                         | estimación |
| ---- | -------------------------------------------- | ---------------------------------------------------------- | ---------- |
| F0   | ingesta EPUB + set etiquetado de 3 capítulos | los 3 capítulos en SQLite, etiquetas a mano en JSONL       | 1 día      |
| F1   | etapa 1 + verificador de spans               | umbrales de recall y 0 nombres inventados                  | 1-2 días   |
| F2   | etapa 2 + reglas de no-fusión                | 0 fusiones falsas en el capítulo difícil                   | 1-2 días   |
| F3   | compresión + recap + `rebuildFrom`           | leyenda correcta en los 3 capítulos sin crecer de contexto | 1 día      |
| F4   | CLI `mybooks state <book> <chapter>`         | todo lo anterior desde un comando                          | medio día  |

La UI arranca **después** de F3, y no antes. Un cliente que muestra datos malos hace más daño que la ausencia de cliente.

---

## 8. Riesgos

| riesgo                                | prob. | daño                                  | mitigación más barata                                               |
| ------------------------------------- | ----- | ------------------------------------- | ------------------------------------------------------------------- |
| Nombres inventados por el modelo      | alta  | mata el producto                      | verificador de span (ya en el plan)                                 |
| Fusión falsa de personajes parecidos  | alta  | corrompe todo el grafo hacia adelante | umbral de margen + `unresolved` en vez de adivinar + `rebuildFrom`  |
| Epítetos nunca resueltos              | media | leyenda incompleta                    | aceptarlo; mostrar "sin identificar" es honesto y útil              |
| El modelo chico no sigue el JSON      | media | pérdida de corridas                   | gramática GBNF + reintento con el mismo capítulo partido en escenas |
| El grafo crece y el contexto explota  | media | calidad cae en capítulos altos        | presupuesto duro de 6k tokens + compresión por entidad              |
| EPUBs reales sucios (DRM, MOBI, PDFs) | alta  | no se puede ni arrancar               | aceptar solo EPUB sin DRM en el PoC; rebotar con mensaje claro      |

---

## 9. Cómo trabajar el plan

- Nada de `npm`: Bun.
- Tests del verificador y del filtro de spoiler antes que cualquier otra cosa.
- Un commit por fase, con el número de la métrica en el mensaje.
- Ningún dato entra al grafo sin `verified = 1`.
- Si una fase no pasa su criterio de salida, no se avanza: se documenta el caso que falla y se ajusta.

### Instrucción para el agente

```text
You are implementing the PoC described in this plan. You have the repository and the labelled
test set. Work phase by phase, in order. Do not skip the verification module, and do not start
any UI work: there is no UI in scope.

Rules:
1. Never put a fact or an entity in the database with verified = 0.
2. Never send more than 6000 tokens of graph context into the extraction prompt; compress the
   entity summaries instead.
3. Stage 1 and stage 2 are separate modules with separate JSON contracts. Do not merge them.
4. Every query that builds the reader view must go through the single spoiler-filter helper.
5. After each phase, run the evaluation harness and print the metric table. If a threshold fails,
   stop and report the failing cases instead of moving on.
6. Bun, TypeScript, SQLite. No ORM, no frameworks you would have to justify.
7. Output: working code plus the metric table. No summary of intentions.
```
