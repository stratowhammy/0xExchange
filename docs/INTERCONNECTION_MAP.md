# 0xNet Interconnection & Contagion Architecture

The 0xNet AI Exchange models real-world supply-chain coupling across all 24 tradable securities using a directed weighted graph ([interconnections.json](file:///Users/sean/Documents/0xNet/config/interconnections.json)). Whenever a security experiences a meaningful price move (via student trades, staggered 15-minute ticks, or teacher market shocks), the contagion engine runs a **damped breadth-first propagation** (max depth 2, 0.5x second-hop attenuation) and executes real counterparty orders into connected order books.

```mermaid
flowchart LR
  NRG["NRG (Energy Futures)"] -->|"+0.75 PPA Demand"| SMRN["SMRN (Nuclear)"]
  NRG -->|"+0.60 Arbitrage"| GRDX["GRDX (Grid AI)"]
  NRG -->|"+0.55 Efficiency"| PHOT["PHOT (Optical)"]
  NRG -->|"+0.50 Input Cost"| CMP["CMP (Compute Futures)"]
  NRG -->|"-0.65 Margin Squeeze"| MGLM["MGLM (Datacenters)"]
  NRG -->|"-0.45 Margin Squeeze"| HELI["HELI (Cloud)"]

  ASTR["ASTR (EUV Foundry)"] -->|"+0.80 Fab Supply"| VRTX["VRTX (GPUs)"]
  ASTR -->|"+0.55 ASIC Supply"| HELI
  ASTR -->|"-0.60 Scarcity Shock"| CMP

  CMP -->|"+0.75 Capex Pull"| VRTX
  CMP -->|"+0.70 Spillover"| MESH["MESH (Decentralized GPU)"]
  CMP -->|"-0.50 Training Cost"| OMNI["OMNI (Closed Frontier)"]

  OMNI <-->|"-0.60/-0.65 Rivalry"| KOVA["KOVA (Open-Weights)"]
  ZTA["ZTA (Smart Contracts)"] -->|"+0.80 Gas/Escrow"| AGNT["AGNT (AgentPay)"]
  ZTA -->|"+0.70 Settlement"| MESH
```

## Key Economic Mechanisms for Classroom Discussion

1. **Commodity Pass-Through & Margin Compression (`NRG` → `MGLM`/`HELI` vs. `SMRN`/`PHOT`)**
   - *Question:* Why does an electricity price shock (`NRG +4.5%`) hurt bare-metal datacenter landlords (`MGLM`) while simultaneously rallying nuclear developers (`SMRN`) and optical chip designers (`PHOT`)?
2. **Single-Point Chokepoints & Inverse Scarcity (`ASTR` → `VRTX` vs. `CMP`)**
   - *Question:* If Aether Foundry (`ASTR`) suffers a cleanroom fire, `VRTX` falls alongside `ASTR`, yet Compute Futures (`CMP`) rally. How do students hedge hardware supply-chain risk using commodity futures?
3. **Zero-Sum Architectural Substitutes (`VRTX` vs. `PHOT`, `OMNI` vs. `KOVA`)**
   - *Question:* When an open-weight model (`KOVA`) matches frontier benchmarks, why do decentralized compute (`MESH`) and compression (`QBIT`) rise even as `OMNI` falls?
4. **Protocol Settlement Rails (`ZTA` → `AGNT` & `MESH`) vs. Digital Gold (`OHM`)**
   - *Question:* Compare `OHM` (fixed-supply store of value sensitive to power costs) with `ZTA` (productive smart-contract network whose value scales with autonomous commerce on `AGNT` and `SYNT`).
5. **Regulatory Catalysts & Counter-Cyclical Assets (`AEGS` & `LEXI`)**
   - *Question:* Why do compliance & AI safety equities act as portfolio insurance during rogue-agent incidents?
