# LLM Resource Tracker (Auto + Manual)

A privacy-focused, local-only Chrome Extension designed to estimate the token, energy (Wh), and water (mL) footprint of your Large Language Model (LLM) interactions. It automatically tracks conversations on **ChatGPT**, **Claude**, and **Gemini**, and provides a manual entry interface for API queries, local models (e.g., Ollama, LM Studio), and offline batch jobs.

The extension functions **fully locally**, with no network requests, tracking, or external telemetry. All logic is self-contained and operates purely on user consent and local heuristic calculations.

---

## Table of Contents
1. [Extension Architecture](#extension-architecture)
2. [Resource Estimation Framework](#resource-estimation-framework)
   - [1. Token Heuristic](#1-token-heuristic)
   - [2. Energy Consumption Model](#2-energy-consumption-model)
   - [3. Water Footprint Model](#3-water-footprint-model)
3. [Everyday Physical Equivalents](#everyday-physical-equivalents)
4. [Ambient Water Stream Visualization](#ambient-water-stream-visualization)
5. [Automatic DOM Scraping & SPA Robustness](#automatic-dom-scraping--spa-robustness)
6. [Detailed Walkthrough Calculations](#detailed-walkthrough-calculations)
   - [Example 1: Small Model (e.g., GPT-4o mini, Gemini Flash)](#example-1-small-model-eg-gpt-4o-mini-gemini-flash)
   - [Example 2: Reasoning Model (e.g., DeepSeek-R1, OpenAI o1)](#example-2-reasoning-model-eg-deepseek-r1-openai-o1)
   - [Example 3: Mixed Query with Image Generation (e.g., ChatGPT + DALL-E 3)](#example-3-mixed-query-with-image-generation-eg-chatgpt--dall-e-3)
7. [Privacy & Performance Guarantees](#privacy--performance-guarantees)

---

## Extension Architecture

The extension is structured as a modular Manifest V3 application:

```mermaid
graph TD
    A[Supported Chat UI ChatGPT / Claude / Gemini] -->|DOM Events & MutationObserver| B(content.js)
    C[Manual Entry Form UI] -->|User Input| D(manualEntry.js)
    B -->|Pipeline Payload| E(storage.js)
    D -->|Pipeline Payload| E
    E -->|Read / Write| F[chrome.storage.local]
    F -->|Data Broadcast| G(popup.js)
    G -->|Render| H[Popup Dashboard UI]
    I(equivalents.js) -->|Magnitude-Adaptive Text| G
    J(waterStream.js) -->|HTML5 Canvas Stream Animation| G
```

*   **`manifest.json`**: Configures Manifest V3, permissions (`storage`), and scripts. Restricts content script injection to specific matching hosts (ChatGPT, Claude, Gemini).
*   **`storage.js`**: The central engine. It exposes the global `LLMTrackerStorage` object, acting as the single source of truth for resource estimation math, schema validation, and storage operations. Both `content.js` and `manualEntry.js` route their payloads through this single pipeline.
*   **`content.js`**: The automated scraper script. Injected into active chat sessions. It monitors user prompt submissions (clicks/keypresses) and assistant responses via a debounced `MutationObserver`. It classifies model classes and identifies image generations directly from DOM states.
*   **`manualEntry.js`**: Handles the manual input form for developers logging API or offline/local models. Feeds directly into `storage.js`.
*   **`equivalents.js`**: Translates raw numerical values (Wh and mL) into human-scale physical equivalents (e.g., LED light bulb runtimes, smartphone charging percentages, cups of water) using magnitude-adaptive bands.
*   **`waterStream.js`**: Renders an interactive, gravity-like water stream on an HTML5 canvas that dynamically changes thickness, breaks, and droplet rates based on today's remaining reference budget.
*   **`popup.html` & `popup.js`**: Main dashboard interface displaying lifetime and daily metrics, visual equivalents, a configurations panel (reference budget, tracking toggle), and a bounded history table (last 20 logs).
*   **`styles.css`**: Provides styling with a dark-slate theme palette, transitions, glassmorphic elements, and adaptive layouts.

---

## Resource Estimation Framework

All estimates are calculated from three core mathematical models in [storage.js](file:///Users/showrinrahman/Downloads/llm-resource-tracker/storage.js).

### 1. Token Heuristic
Because Chrome extensions cannot intercept raw BPE/SentencePiece tokenizer bytes inside a closed web app context without invasive main-world prototype pollution, text length is parsed as a heuristic:

$$\text{Tokens} \approx \text{max}\left(0, \text{round}\left(\frac{\text{Length}_{\text{prompt}} + \text{Length}_{\text{response}}}{4}\right)\right)$$

*   *Heuristic Basis:* Standard English prose averages approximately 4 characters per token.
*   *Limitations:* Code blocks, CJK character structures, Bangla, emojis, and non-English scripts degrade the precision of this ratio. It serves as an order-of-magnitude estimator.

### 2. Energy Consumption Model
Calculations are derived from empirical inference benchmarks synthesized by **Jegham et al. ("How Hungry is AI? Benchmarking Energy, Water, and Carbon Footprint of LLM Inference")**.

Energy consumption is divided into three execution modalities:

#### A. Standard Text Queries (Per-Token Pricing)
Models are categorized into three performance tiers, each assigned a constant representing Watt-hours consumed per 1,000 processed tokens ($Wh/1K\ tokens$):

| Tier | Factor ($Wh/1K\ tokens$) | Example Models |
| :--- | :---: | :--- |
| **`small`** | $0.42$ | GPT-4o mini, Gemini Flash, Claude Haiku, mini variations |
| **`medium`** | $0.50$ | Default average fallback |
| **`large`** | $0.80$ | Claude Sonnet/Opus, Gemini Pro/Ultra, Llama-3-70B+ |
| **`custom`** | *User-defined* | Custom local models |

$$\text{Energy}_{\text{text}} (Wh) = \frac{\text{Tokens}}{1,000} \times \text{Tier Factor}$$

#### B. Reasoning Models (Flat-Rate Pricing)
Reasoning models (e.g., OpenAI o1/o3, DeepSeek-R1, and models operating in "extended thinking" mode) consume thousands of hidden thinking tokens before generating visible output. Applying text-length metrics undercounts their footprint by up to two orders of magnitude. 

Per Jegham et al.'s benchmarks, reasoning queries are modeled with a flat energy consumption rate:

$$\text{Energy}_{\text{text}} (Wh) = 33\ Wh\quad(\text{Flat rate per query})$$

#### C. Image Generations (Flat-Rate Pricing)
Image diffusion models do not use text-token sizing. Energy varies with resolution, sampling steps, and network passes. Benchmarks place a high-quality image generation between $12\ Wh$ and $50\ Wh$. The extension applies a flat midpoint representation:

$$\text{Energy}_{\text{images}} (Wh) = \text{Images Generated} \times 30\ Wh$$

#### Combined Energy Equation:
$$\text{Energy}_{\text{total}} = \text{Energy}_{\text{text}} + \text{Energy}_{\text{images}}$$

---

### 3. Water Footprint Model
The water footprint estimation is built on the framework established by **Li et al. ("Making AI Less Thirsty: Uncovering and Addressing the Secret Water Footprint of AI Models")**.

The model maps server-level energy consumption to operational and supply-chain water usage:

$$\text{Water} (mL) = \text{Energy}_{\text{total}} (Wh) \times \text{Water Coefficient}$$

Where the **Water Coefficient** is calculated as:

$$\text{Water Coefficient} = \text{WUE}_{\text{onsite}} + \left(\text{PUE} \times \text{EWIF}\right)$$

*   **$\text{WUE}_{\text{onsite}}$ (Water Usage Effectiveness, $L/kWh \equiv mL/Wh$):** On-site water evaporated at the data center facility for thermal cooling per unit of IT hardware energy.
*   **$\text{PUE}$ (Power Usage Effectiveness):** The ratio of total data center facility energy input to IT equipment energy. It acts as an overhead multiplier for off-site electrical calculations.
*   **$\text{EWIF}$ (Electricity Water Intensity Factor, $L/kWh \equiv mL/Wh$):** Supply-chain water consumed during electricity generation (e.g., hydroelectric evaporation, thermoelectric cooling power plants).

#### Presets and Regional Coefficients:
Data center efficiencies and electrical grid profiles exhibit strong geographic differences. The extension defines three regional presets:

| Region | PUE | $\text{WUE}_{\text{onsite}}$ ($mL/Wh$) | EWIF ($mL/Wh$) | Derived Coefficient ($mL/Wh$) |
| :--- | :---: | :---: | :---: | :---: |
| **`global`** *(Default)* | $1.20$ | $1.80$ | $3.14$ | $1.80 + (1.20 \times 3.14) = \mathbf{5.568}$ |
| **`us`** | $1.18$ | $1.92$ | $3.50$ | $1.92 + (1.18 \times 3.50) = \mathbf{6.050}$ |
| **`eu`** | $1.15$ | $0.55$ | $1.20$ | $0.55 + (1.15 \times 1.20) = \mathbf{1.930}$ |

---

## Everyday Physical Equivalents

To translate numerical physical units into relatable contexts, [equivalents.js](file:///Users/showrinrahman/Downloads/llm-resource-tracker/equivalents.js) applies magnitude-adaptive thresholds. 

### Reference Constants:
*   **Teaspoon:** $5\ mL$
*   **Glass of Water:** $250\ mL$
*   **Water Bottle:** $500\ mL$
*   **Danish Resident's Daily Household Water:** $100\ L$ ($100,000\ mL$) *(EEA statistic)*
*   **10W LED Bulb:** $10\ W$ (Equivalent to $6\text{ bulb-minutes per }Wh$)
*   **Smartphone Full Charge:** $12\ Wh$
*   **Ultrabook Laptop Full Charge:** $60\ Wh$

### Mapping Thresholds:

#### Water (mL)
1.  **$< 25\ mL$:** $\approx X\text{ teaspoons of water}$ *(where $X = \frac{mL}{5}$)*
2.  **$< 250\ mL$:** $\approx X\%\text{ of a drinking glass (250 mL)}$ *(where $X = \frac{mL}{250} \times 100$)*
3.  **$< 3,000\ mL$:** $\approx X \times 500\ mL\text{ water bottles}$ *(where $X = \frac{mL}{500}$)*
4.  **$< 100,000\ mL$:** $\approx X\%\text{ of a Danish resident's daily water (~100 L)}$ *(where $X = \frac{mL}{100,000} \times 100$)*
5.  **$\ge 100,000\ mL$:** $\approx X\text{ days of a Danish resident's household water}$ *(where $X = \frac{mL}{100,000}$)*

#### Energy (Wh)
1.  **$< 2\ Wh$:** $\approx X\text{ minutes of a 10 W LED bulb}$ *(where $X = Wh \times 6$)*
2.  **$< 12\ Wh$:** $\approx X\%\text{ of a smartphone charge}$ *(where $X = \frac{Wh}{12} \times 100$)*
3.  **$< 600\ Wh$:** $\approx X\text{ smartphone full charges}$ *(where $X = \frac{Wh}{12}$)*
4.  **$\ge 600\ Wh$:** $\approx X\text{ laptop charges (60 Wh each)}$ *(where $X = \frac{Wh}{60}$)*

*Formatting constraint: Outputs $<10$ show one decimal digit; outputs $\ge10$ round to the nearest whole integer.*

---

## Ambient Water Stream Visualization

The dashboard includes a canvas-rendered vertical water stream that flows from a burette tick scale, depleting based on a daily consumption reference budget.

```mermaid
graph TD
    A[Today's Water Consumption mL] -->|Compare to Daily Budget| B(Level Calculation 0-100%)
    C[Today's Interaction Count] -->|Frequency Scaling| D(Stream Intensity 0.35 - 2.0)
    B -->|depletionProfile| E[Visual Parameters: Width, Speed, Alphas, Breaks]
    D -->|depletionProfile| E
    E -->|HTML5 Canvas Rendering Loop| F[Animated Fluid Stream & Impact Pool]
```

### 1. Depletion Level ($\%$)
Calculated from the total water logged today versus the user-configured daily reference budget (default $250\ mL$):

$$\text{Level} (\%) = \text{max}\left(0, 100 - \left(\frac{\text{Water}_{\text{today}}}{\text{Budget}_{\text{daily}}} \times 100\right)\right)$$

This level is fed into a Hermite smoothstep interpolation function to dynamically fade the stream through visual stages:
*   **$100\% - 75\%$:** Full, thick, stable laminar stream.
*   **$75\% - 40\%$:** Narrowing, softer stream flow.
*   **$40\% - 15\%$:** Thin stream displaying traveling void breaks.
*   **$15\% - 0\%$:** Stream fades out entirely; sparse droplets drift downwards.

### 2. Stream Flow Intensity
The frequency of your active chat interactions drives the speed of the animation. If you use models frequently, the stream flows faster to reflect grid activity:

$$\text{Intensity} = \text{min}\left(2.0, \text{max}\left(0.35, 0.35 + \text{Interactions}_{\text{today}} \times 0.065\right)\right)$$

*   *On-Site Cooling Share:* The stream tooltip displays the on-site cooling portion of your water footprint ($L$):
    
    $$\text{Cooling Portion} (L) = \frac{\text{Water}_{\text{today}} \times \left(\frac{\text{WUE}_{\text{onsite}}}{\text{Water Coefficient}}\right)}{1,000}$$

---

## Automatic DOM Scraping & SPA Robustness

To track resource use automatically, `content.js` monitors active chat tabs using a passive approach:

1.  **Submit Listening:** Installs passive listeners on the composer container for `Enter` keystrokes and `click` events on the chat submit button. When triggered, it reads the raw composer text *synchronously* before the web application's framework clears it.
2.  **Streaming Observer:** Once a prompt is submitted, a `MutationObserver` attaches to the main chat layout element. The script debounces incoming DOM change events:
    *   It waits for **$2,500\ ms$ of absolute silence** (no DOM changes) to determine that the model's text stream has completed.
    *   A fallback safety timeout halts observation after **$180,000\ ms$ (3 minutes)** to prevent battery drain.
3.  **Parsing & Deduplication:** The script extracts the last assistant message node, counts generated images (filtering out UI icons/avatars by tracking image dimensions $>200\times200\ px$), extracts the active model name from the UI selector button, and classifies it into an energy tier. Identical prompt submissions logged within $4,000\ ms$ or duplicate completions processed within $60,000\ ms$ are automatically dropped.

---

## Detailed Walkthrough Calculations

Here are three mathematical walkthroughs tracing how specific inputs traverse the estimation pipeline.

### Example 1: Small Model (e.g., GPT-4o mini, Gemini Flash)
A user inputs a prompt and receives a response on a chat site classified under the `small` tier.

#### 1. Input Context
*   **Prompt text length:** $4,000\text{ characters}$
*   **Response text length:** $8,000\text{ characters}$
*   **Model Tier:** `small` (Factor = $0.42\ Wh/1K\ tokens$)
*   **Water Preset:** `global` (WUE = $1.80$, PUE = $1.20$, EWIF = $3.14$)

#### 2. Step-by-Step Calculation
1.  **Token Count Estimation:**
    $$\text{Tokens} = \text{round}\left(\frac{4,000 + 8,000}{4}\right) = \mathbf{3,000\text{ tokens}}$$
2.  **Energy Calculation:**
    $$\text{Energy} = \frac{3,000}{1,000} \times 0.42 = \mathbf{1.26\ Wh}$$
3.  **Water Calculation:**
    $$\text{Water} = 1.26 \times 5.568 = \mathbf{7.0157\ mL}\quad(\text{Rounded to 4 decimal places})$$

#### 3. Everyday Equivalents Translation
*   **Water Equivalence:**
    Since $7.0157\ mL < 25\ mL$, the teaspoon band is active:
    $$\frac{7.0157}{5} = 1.40314 \to \mathbf{1.4}\quad(\text{Since } <10)$$
    *Result:* `≈ 1.4 teaspoons of water`
*   **Energy Equivalence:**
    Since $1.26\ Wh < 2\ Wh$, the LED bulb band is active:
    $$1.26 \times \left(\frac{60}{10}\right) = 7.56 \to \mathbf{7.6}\quad(\text{Since } <10)$$
    *Result:* `≈ 7.6 min of a 10 W LED bulb`

---

### Example 2: Reasoning Model (e.g., DeepSeek-R1, OpenAI o1)
A user submits a request to a reasoning model. The visible output is short, but the reasoning process consumes significant computing overhead.

#### 1. Input Context
*   **Prompt text length:** $1,500\text{ characters}$
*   **Response text length:** $3,000\text{ characters}$
*   **Model Tier:** `reasoning` (Flat $33\ Wh$ per query)
*   **Water Preset:** `global`

#### 2. Step-by-Step Calculation
1.  **Token Count Estimation:**
    *Tokens are estimated and saved for user reference:*
    $$\text{Tokens} = \text{round}\left(\frac{1,500 + 3,000}{4}\right) = \mathbf{1,125\text{ tokens}}$$
2.  **Energy Calculation:**
    Since the model is classified as `reasoning`, token-based math is bypassed:
    $$\text{Energy} = \mathbf{33\ Wh}\quad(\text{Flat query rate})$$
3.  **Water Calculation:**
    $$\text{Water} = 33 \times 5.568 = \mathbf{183.744\ mL}$$

#### 3. Everyday Equivalents Translation
*   **Water Equivalence:**
    Since $183.744\ mL$ is in the range $[25\ mL, 250\ mL)$, the drinking glass band is active:
    $$\text{round}\left(\frac{183.744}{250} \times 100\right)\% = \text{round}(73.4976)\% = \mathbf{73\%}$$
    *Result:* `≈ 73% of a drinking glass (250 mL)`
*   **Energy Equivalence:**
    Since $33\ Wh$ is in the range $[12\ Wh, 600\ Wh)$, the smartphone charge band is active:
    $$\frac{33}{12} = 2.75 \to \mathbf{2.8}\quad(\text{Since } <10)$$
    *Result:* `≈ 2.8 smartphone full charges`

---

### Example 3: Mixed Query with Image Generation (e.g., ChatGPT + DALL-E 3)
A user requests image creation in chat. The model returns brief response text and generates two images.

#### 1. Input Context
*   **Prompt text length:** $400\text{ characters}$
*   **Response text length:** $800\text{ characters}$
*   **Generated Image Count:** $2$
*   **Model Name Detected:** "GPT-4o" (Classified as `small` tier, Factor = $0.42\ Wh/1K\ tokens$)
*   **Water Preset:** `global`

#### 2. Step-by-Step Calculation
1.  **Token Count Estimation:**
    $$\text{Tokens} = \text{round}\left(\frac{400 + 800}{4}\right) = \mathbf{300\text{ tokens}}$$
2.  **Energy Calculation:**
    *   *Text Energy:*
        $$\text{Energy}_{\text{text}} = \frac{300}{1,000} \times 0.42 = 0.126\ Wh$$
    *   *Image Energy:*
        $$\text{Energy}_{\text{images}} = 2 \times 30\ Wh = 60\ Wh$$
    *   *Total Energy:*
        $$\text{Energy}_{\text{total}} = 0.126 + 60 = \mathbf{60.126\ Wh}$$
3.  **Water Calculation:**
    $$\text{Water} = 60.126 \times 5.568 = \mathbf{334.7816\ mL}\quad(\text{Rounded to 4 decimal places})$$

#### 3. Everyday Equivalents Translation
*   **Water Equivalence:**
    Since $334.7816\ mL$ is in the range $[250\ mL, 3,000\ mL)$, the water bottle band is active:
    $$\frac{334.7816}{500} = 0.66956 \to \mathbf{0.7}\quad(\text{Since } <10)$$
    *Result:* `≈ 0.7 × 500 mL water bottles`
*   **Energy Equivalence:**
    Since $60.126\ Wh$ is in the range $[12\ Wh, 600\ Wh)$, the smartphone charge band is active:
    $$\frac{60.126}{12} = 5.0105 \to \mathbf{5.0}\quad(\text{Since } <10)$$
    *Result:* `≈ 5.0 smartphone full charges`

---

## Privacy & Performance Guarantees

*   **No Network Requests:** The extension possesses no remote origin permissions and does not initiate fetch/XHR calls. It cannot transmit details outside your browser.
*   **Local Storage Bounds:** Captured metadata (truncated to 2,000 characters per text field to avoid exceeding Chrome storage allocations) is written into `chrome.storage.local`. The history is managed using a strict FIFO ring buffer capped at a maximum of $200$ entries. 
*   **Non-Intrusive Execution:**
    *   Content scripts act as passive observers. They do not block UI events or inject structural changes into web chat platforms.
    *   The `MutationObserver` runs only during active generations and automatically detaches during idle periods.
    *   Animations adapt automatically to system-level reduced motion preferences (`prefers-reduced-motion: reduce`), bypassing rendering cycles for improved hardware accessibility.
