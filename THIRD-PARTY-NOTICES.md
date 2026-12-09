# Third-party notices

opentruffle's own code, documentation and assets are released under the [GNU AGPLv3 license](LICENSE) (`AGPL-3.0-only`).
This file lists what comes from other people: what a release redistributes, and what a box
downloads from third parties when it is installed. Each item keeps its own license.

This file is maintained by hand. When you add a dependency, a font, a dataset, a model or anything
else that is not the project's own work, add it here with its license.

## 1. In this repository

The repository contains no third-party code, fonts, images or audio. In particular:

- `templates/app-python/vendor/opentruffle-app` is a copy of the project's own SDK
  (`sdk/python/opentruffle_app`), kept identical by a test.
- `assets/icon.svg`, the screenshots under `packages/web/test` and the images the devworld demo
  generates are the project's own work.
- The three audio clips in `packages/speech/test/fixtures` are a few seconds of spoken test audio
  each. The repository does not record how they were produced; record it here when you know.
- `evals/manifest.json` names third-party datasets by repository and revision but contains none
  of their data (see section 3).

## 2. JavaScript dependencies

A release ships the production dependencies of the server and the command line as installed
packages under `node_modules`, each with the license file its package publishes, and bundles the
PWA's dependencies into `web/`. `pnpm licenses list --prod` prints the full list. By license
family (289 packages when this file was written):

| License                                                                | Packages                                                                                                                                          | Notes                                                                                             |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| MIT, MIT-0, ISC, 0BSD, BlueOak-1.0.0, Unlicense, MIT and Zlib (`pako`) | about 200                                                                                                                                         | Permissive                                                                                        |
| Apache-2.0                                                             | 51                                                                                                                                                | Permissive; keep `NOTICE` files where a package ships one                                         |
| BSD-2-Clause, BSD-3-Clause, BSD                                        | 26                                                                                                                                                | Permissive                                                                                        |
| MPL-2.0                                                                | `ical.js`, `web-push`                                                                                                                             | Weak copyleft, per file. Used unmodified; their source is the published npm package.              |
| OFL-1.1                                                                | `@fontsource-variable/newsreader`, `@fontsource-variable/instrument-sans`                                                                         | Fonts, see below                                                                                  |
| PSF-2.0                                                                | `argparse`                                                                                                                                        | Permissive                                                                                        |
| Dual licensed                                                          | `dompurify` (MPL-2.0 or Apache-2.0), `jszip` (MIT or GPL-3.0-or-later), `@zone-eu/mailsplit` (MIT or EUPL-1.1+), `sqlite-vec` (MIT or Apache-2.0) | opentruffle uses each under its permissive option: Apache-2.0 for `dompurify`, MIT for the others |

No dependency is under the GPL, LGPL or AGPL alone.

### Fonts

The PWA embeds two typefaces, both under the SIL Open Font License, Version 1.1
(<https://openfontlicense.org>):

- **Newsreader**. Copyright 2020 The Newsreader Project Authors
  (<https://github.com/productiontype/Newsreader>).
- **Instrument Sans**. Copyright 2022 The Instrument Sans Project Authors
  (<https://github.com/Instrument/instrument-sans>).

The font files are unmodified copies from the `@fontsource-variable` packages. The icons are
[Phosphor Icons](https://phosphoricons.com) (MIT).

## 3. Evaluation data in a release

The release workflow builds the Dream eval pack (`scripts/build-evals-pack.py`) and ships it
inside the release. The pack holds small fixed subsets of the following datasets, converted to
the trainer's format. The repositories and exact revisions are pinned in `evals/manifest.json`.
Licenses are the ones each repository declared on the Hugging Face Hub on 2026-12-09.

| Dataset (Hugging Face repository)                   | License                                                        | Used for                                                                 |
| --------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `HuggingFaceFW/fineweb-edu`                         | ODC-By 1.0                                                     | `fineweb_edu_ppl`, `needle_16k_ll`                                       |
| `Salesforce/wikitext`                               | CC BY-SA 3.0 and GFDL                                          | `wikitext_ppl`                                                           |
| `TIGER-Lab/MMLU-Pro`                                | MIT                                                            | `mmlu_pro`                                                               |
| `allenai/ai2_arc`                                   | CC BY-SA 4.0                                                   | `arc_challenge`                                                          |
| `Rowan/hellaswag`                                   | None declared on the Hub (the authors' code repository is MIT) | `hellaswag`                                                              |
| `openai/gsm8k`                                      | MIT                                                            | `gsm8k_gold_ll`                                                          |
| `HuggingFaceH4/MATH-500`                            | None declared on the Hub                                       | `math500_gold_ll`                                                        |
| `google-research-datasets/mbpp`                     | CC BY 4.0                                                      | `mbpp_ppl`                                                               |
| `openai/openai_humaneval`                           | MIT                                                            | `humaneval_ppl`                                                          |
| `NousResearch/hermes-function-calling-v1`           | Apache-2.0                                                     | `hermes_fc_traj_ppl`, the function-calling generation eval, tool anchors |
| `gorilla-llm/Berkeley-Function-Calling-Leaderboard` | Apache-2.0                                                     | `bfcl_traj_ppl`                                                          |
| `HuggingFaceH4/ultrachat_200k`                      | MIT                                                            | `multiturn_chat_ppl`, chat anchors                                       |
| `openlanguagedata/flores_plus`                      | CC BY-SA 4.0, gated                                            | `flores_ppl`                                                             |
| `Anthropic/hh-rlhf`                                 | MIT                                                            | `refusal_pref_ll`                                                        |
| `google/IFEval`                                     | Apache-2.0                                                     | the instruction-following generation eval                                |

The subsets stay under their sources' licenses; the AGPL-3.0 license of this repository does not
apply to them. Three points need attention before a release is published:

- **FLORES+ is gated.** Access requires agreeing not to re-host it where web crawlers could pick
  it up, and to keep it out of training data. A public release that contains FLORES+ sentences
  has to respect that.
- **Two sources declare no license** on the Hub (`Rowan/hellaswag`, `HuggingFaceH4/MATH-500`).
- **The share-alike and attribution licenses** (CC BY-SA, CC BY, ODC-By, GFDL) require the pack
  to carry attribution and the license. The pack's `manifest.json` records each source repository
  and revision.

## 4. Container images

A release publishes container images built from `deploy/containers/`. Each contains a Linux
distribution base (Fedora, Ubuntu or the official Node.js and Python images) under that
distribution's licenses, plus:

| Image           | Contains                                                                                           | License                                                                                                      |
| --------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `llama-vulkan`  | [llama.cpp](https://github.com/ggml-org/llama.cpp), built from source                              | MIT                                                                                                          |
| `gufo`          | The Gufo release binary and the ROCm runtime                                                       | Gufo: MIT. ROCm: its components' own licenses                                                                |
| `browser`       | Chromium, `agent-browser`, noVNC                                                                   | BSD-3-Clause and others (Chromium); see each project                                                         |
| `sandbox`       | Python with `httpx`, `beautifulsoup4` and `python-dateutil`                                        | Python: PSF-2.0. `httpx`: BSD-3-Clause. `beautifulsoup4`: MIT. `python-dateutil`: Apache-2.0 or BSD-3-Clause |
| `dream-trainer` | PyTorch for ROCm, Transformers, PEFT, bitsandbytes, flash-linear-attention, llama.cpp's GGUF tools | BSD-3-Clause, Apache-2.0, MIT; see each project                                                              |

The `org.opencontainers.image.licenses="AGPL-3.0-only"` label on these images describes the project's own
files in them, not the whole image.

SearXNG (AGPL-3.0) is not rebuilt or republished: a box pulls the upstream image by digest and
runs it unmodified as a separate service.

## 5. Downloaded at install time, not redistributed

The installer and core download these from their publishers. opentruffle does not redistribute
them, and their licenses bind whoever runs the box. Check each model card before you redistribute
anything you build with a model.

| Component                                                                                                                          | Publisher's license                                   |
| ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Qwen4-35B-A3B (the core model, and the Dream training checkpoint)                                                                  | Apache-2.0                                            |
| Qwen3.8-Flash-Next (`max` profile only)                                                                                            | A separate community license, not Apache-2.0          |
| harrier-oss-v1-0.6b (embeddings)                                                                                                   | MIT                                                   |
| mxbai-rerank-large-v2 (reranker)                                                                                                   | Apache-2.0                                            |
| Parakeet-TDT-0.6B-v3 (speech to text), Kokoro-82M (text to speech), TEN-VAD (voice activity detection), as packaged by sherpa-onnx | See each model's card                                 |
| Node.js                                                                                                                            | MIT, with bundled components under their own licenses |
| Tailscale client                                                                                                                   | BSD-3-Clause                                          |
