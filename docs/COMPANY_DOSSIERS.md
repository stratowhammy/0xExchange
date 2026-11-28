# 0xNet AI Securities Exchange — Classroom Handbook & Company Dossiers

Welcome to the **0xNet AI Securities Exchange**, a stock market simulator built on **OPEX** (`opexdev/core`) where students trade AI-sector stocks, raw computing and energy futures, and digital currencies. Everything on the exchange is priced in **Delta (`Δ`)**, which always stays equal to `1.00 Δ`.

---

## Exchange Currencies & Commodity Benchmarks

### 1. `Δ` — Delta (Constant Cash Currency)
- **Value Rule:** `1.00 Δ = 1.00 Δ` (never changes).
- **Role:** Acts like the US dollar on the exchange. Students start with `100,000.00 Δ` in cash to buy and sell everything else.

### 2. `OHM` — Ohm (Digital Gold, like Bitcoin)
- **Starting Price:** `42,000.00 Δ` | **Pair:** `OHM`
- **Plain-English Summary:** Hard-capped at 21 million coins. Investors treat Ohm like digital gold, though big jumps in electricity prices (`NRG`) squeeze Ohm miners and can cause them to sell coins.

### 3. `ZTA` — Zeta (Smart Contract Money, like Ethereum)
- **Starting Price:** `2,800.00 Δ` | **Pair:** `ZTA`
- **Plain-English Summary:** Programmable digital money that runs automatic "smart contracts" for AI bots and shared computer networks (`MESH`, `AGNT`, `GRDX`). When those apps get busier, demand for Zeta rises.

### 4. `NRG` — Grid Energy Futures (1 MWh)
- **Starting Price:** `85.00 Δ` | **Pair:** `NRG`
- **Plain-English Summary:** Bulk wholesale electricity bought ahead of time for giant AI data centers. Expensive electricity hurts data centers (`MGLM`, `HELI`) and boosts nuclear (`SMRN`), smart batteries (`GRDX`), and energy-saving chips (`PHOT`).

### 5. `CMP` — Compute Futures (100 Tensor-Hours)
- **Starting Price:** `320.00 Δ` | **Pair:** `CMP`
- **Plain-English Summary:** Bulk AI server time bought and sold like a commodity. Costlier compute helps chipmakers (`VRTX`) and server landlords (`MGLM`, `MESH`), while squeezing AI labs (`OMNI`) and applied AI apps (`BIOL`, `SYNT`, `KINT`).

---

## The 20 Listed AI Corporations

| Ticker | Company | Sector | Initial Price (Δ) | Plain-English Role |
| :--- | :--- | :--- | ---: | :--- |
| **VRTX** | Vortex Silicon Corp. | Silicon & Hardware | 540.00 | Top designer of powerful AI chips (depends on `ASTR` to build them) |
| **ASTR** | Aether Foundry Ltd. | Silicon & Hardware | 310.00 | Precision chip factory that builds almost all frontier AI chips |
| **PHOT** | Photonix Optical Compute | Silicon & Hardware | 145.00 | Light-based AI chips that cut electricity use by 70% |
| **CRYO** | CryoCore Thermal Systems | Silicon & Hardware | 118.00 | Liquid-cooling server tanks that keep hot AI chips from overheating |
| **SMRN** | Solis Modular Nuclear | Energy & Grid Infrastructure | 92.00 | Compact nuclear reactors built right next to AI data centers |
| **GRDX** | GridPulse AI Balancing | Energy & Grid Infrastructure | 68.00 | Giant smart batteries that profit from electricity price swings |
| **FLUX** | FluxCore Power Systems | Energy & Grid Infrastructure | 104.00 | Heavy-duty transformers and wiring that feed power to AI buildings |
| **MGLM** | Megalith AI Datacenters | Cloud & Datacenters | 225.00 | Giant warehouse landlords renting out powered AI server rooms |
| **HELI** | Helios Hyperscale Cloud | Cloud & Datacenters | 285.00 | Major corporate cloud platform running AI apps for banks and firms |
| **MESH** | TensorMesh Decentralized Cloud | Cloud & Datacenters | 48.00 | "Airbnb for spare graphics cards" paid out via Zeta (`ZTA`) |
| **OMNI** | OmniMind Research Labs | Foundation Models & Data | 410.00 | Top private AI lab charging per use for its smartest chatbots |
| **KOVA** | Kova Open-Weight Foundation | Foundation Models & Data | 132.00 | Publishes free open AI models and sells custom business setups |
| **CORP** | CorpusVault Data Licensing | Foundation Models & Data | 76.00 | Legal library selling clean science, law, and medical training data |
| **BIOL** | BioLoom Generative Therapeutics | Applied AI & Robotics | 164.00 | Biotech firm using AI to design new medicines faster |
| **KINT** | Kinetix Humanoid Robotics | Applied AI & Robotics | 195.00 | Walking factory and warehouse robots with onboard AI brains |
| **SYNT** | SynthCode Autonomous Engineering | Applied AI & Robotics | 138.00 | AI software-engineer bots that write and fix code 24/7 |
| **LEXI** | LexiQuant Legal & Financial AI | Applied AI & Robotics | 112.00 | Fact-checked AI assistant for lawyers, banks, and auditors |
| **AEGS** | Aegis AI Alignment & Defense | AI Security & Agent Economy | 96.00 | AI security guards and safety testers that block rogue bots |
| **AGNT** | AgentPay Autonomous Commerce | AI Security & Agent Economy | 58.00 | Digital wallets letting AI bots pay fractions of a cent on `ZTA` |
| **QBIT** | QuantaEdge Neural Compression | AI Security & Agent Economy | 84.00 | Compression software that shrinks giant AI models 10x smaller |

> Full high-school-friendly backstories, catalysts, and risks are stored in [exchange-catalog.json](file:///Users/sean/Documents/0xNet/config/exchange-catalog.json) and viewable in the **Markets & Company Dossiers** tab.
