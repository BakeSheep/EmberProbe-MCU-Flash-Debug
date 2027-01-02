# Third-Party Notices

The Webviews include two variable WOFF2 fonts under the SIL Open Font License 1.1:

- Inter 4.001, Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter).
  See [Inter license](src/webview/fonts/OFL-inter.txt).
- Source Code Pro 1.026 (Latin subset from Fontsource), © 2023 Adobe (http://www.adobe.com/), with Reserved Font Name ‘Source’.
  See [Source Code Pro license](src/webview/fonts/OFL-source-code-pro.txt).

The extension includes a zero-import WebAssembly parser (`resources/elf-wasm/emberprobe_elf_wasm.wasm`) built from the
EmberProbe Rust crates in `native/elf-core/` and `native/elf-wasm/` (MIT), linking `object`, `gimli`, `ihex`,
`cpp_demangle`, `rustc-demangle`, `flate2` (`miniz_oxide`), `ruzstd`, `serde`, and `serde_json` under their respective
permissive licenses (MIT / Apache-2.0 / 0BSD / Unlicense / Zlib / Unicode-3.0). `native/probe-rs/` shares
`native/elf-core/` (`object` and `ihex`) for ELF32 and Intel HEX parsing. `resources/elf-wasm/manifest.json` records
the WASM artifact size and SHA-256 digest, and `resources/elf-wasm/THIRD_PARTY_NOTICES.txt` retains the generated
dependency versions, license declarations, and license texts from the locked Cargo graph.

The optional native sampling helper directly links probe-rs 0.32.0 (MIT OR Apache-2.0), including its USB and Rust
runtime dependencies, with the EmberProbe patches in `native/probe-rs/` (`0001-cmsis-dap-read-interface-string.patch`
and `0002-configure-ahb-ap-cacheability.patch`) and EmberProbe-authored `native/probe-rs/apm32-flash.c` (MIT). Each
platform package under resources/probe-rs/ retains a generated THIRD_PARTY_NOTICES.txt with dependency versions,
license declarations and the license/notice files from the locked Cargo packages. The Cargo lockfile and helper source
are included under native/probe-rs/. The helper uses STM32C5 target definitions and Flash algorithms from
STMicroelectronics STM32C5 DFP 2.1.0. The BSD 3-Clause license and STMicroelectronics copyright notice are provided in
resources/probe-rs-targets/STM32C5-LICENSE.md and in each native helper's THIRD_PARTY_NOTICES.txt.

The bundled extension includes the following npm runtime packages:

- `tar` 7.5.23, `chownr` 3.0.0, `minipass` 7.1.3, and `yallist` 5.0.0 — [Blue Oak Model License 1.0.0](https://blueoakcouncil.org/license/1.0.0)
- `@isaacs/fs-minipass` 4.0.1 — ISC License, Copyright (c) Isaac Z. Schlueter and Contributors
- `minizlib` 3.1.0 — MIT License, Copyright (c) 2017-2023 Isaac Z. Schlueter and Contributors; Node.js contributors; Joyent, Inc. and other Node contributors
- `fast-xml-parser` 5.12.1 and its runtime dependencies (`@nodable/entities`, `fast-xml-builder`, `is-unsafe`, `path-expression-matcher`, `strnum`, `anynum`, and `xml-naming`) — MIT License
- `jsonc-parser` 3.3.1 — MIT License
- `semver` 7.8.6 — ISC License, Copyright (c) Isaac Z. Schlueter and Contributors
- `yauzl` 3.4.0 and `pend` 1.2.0 — MIT License
- `koffi` 3.3.8 and its Windows and Linux x64 native bindings — MIT License, Copyright (c) 2026 Niels Martignène. The packaged dependencies retain the Koffi license.
- `yaml` 2.9.1 — ISC License, Copyright Eemeli Aro <eemeli@gmail.com>
- `toml-eslint-parser` 1.0.3 — MIT License, Copyright (c) 2021 Yosuke Ota
- `eslint-visitor-keys` 5.0.1 — Apache License 2.0, reproduced below
- `@xterm/xterm` 6.0.0, `@xterm/addon-fit` 0.11.0, `@xterm/addon-search` 0.16.0, `@xterm/addon-webgl` 0.19.0, and `@xterm/addon-web-links` 0.12.0 (bundled in `dist/rttPanelXterm.js` and `dist/rttPanelXterm.css`) — MIT License, Copyright (c) The xterm.js authors; Copyright (c) 2014-2016 SourceLair Private Company; originally based on `term.js` (Copyright (c) 2012-2013 Christopher Jeffrey) and `jslinux` (Copyright (c) 2011 Fabrice Bellard)

Sidebar MCU configuration icons include SVG path data from Microsoft's `@vscode/codicons` (`microsoft/vscode-codicons`) under the MIT License (Copyright (c) Microsoft Corporation).

The MCP server (`dist/mcp-server.js`) bundles:

- `@modelcontextprotocol/sdk` 1.32.2 — MIT License, Copyright (c) 2024 Anthropic, PBC
- `cross-spawn` 7.0.6, `path-key` 3.1.1, `shebang-command` 2.0.0, and `shebang-regex` 3.0.0 — MIT License
- `which` 2.0.2 and `isexe` 2.0.0 — ISC License
- `zod` 4.6.7 — MIT License, Copyright (c) 2025 Colin McDonnell
- `ajv` 8.20.0 — MIT License, Copyright (c) 2015-2017 Evgeny Poberezkin; `ajv-formats` 3.0.1, `fast-deep-equal` 3.1.3 and `json-schema-traverse` 1.0.0 — MIT License
- `zod-to-json-schema` 3.25.2 — ISC License, Copyright (c) 2020, Stefan Terdell
- `fast-uri` 3.1.9 — BSD 3-Clause License, reproduced below

Windows x64, Linux x64 and macOS ARM64 packages each contain an EmberProbe-modified OpenOCD build based on upstream OpenOCD revision `782e24ef5b13175b0017570dd11424410bc8e4f5` (with Jim Tcl 0.84, libjaylink 0.5.0, and, on Windows and Linux, xPack 0.12.0-7 dependency libraries), with the GPL-2.0-or-later patches in `native/openocd/`: the EmberProbe scatter patch (`0001`), STMicroelectronics' `stm32c5x.cfg` from pending upstream review 9699 (`0003`; `stldr` merged upstream in `e83d622b1`), an EmberProbe change selecting bundled flash loaders (`0004`), dual-bank flash patches for GD32F30x (`0005-gd32f30x-dual-bank.patch`) and Artery AT32 (`0006-artery-dual-bank.patch`), CMSIS-DAP TCP framing and optional DAPP v1 negotiation (`0007-cmsis-dap-tcp.patch`), pinned upstream backports for STM32H5 (`0008-upstream-stm32h5-support.patch`) and FreeRTOS/DPv2+ DORMANT/GDB memory-map fixes (`0009-upstream-stability-backports.patch`), and Tcl no-echo compatibility (`0010-emberprobe-tcl-noecho.patch`). These are not official xPack binaries. On macOS ARM64, `native/openocd/build-darwin.sh` builds libusb 1.0.29, libftdi1 1.5 and HIDAPI 0.15.0 from the locked source inputs. Component licenses are included in each runtime archive under `distro-info/licenses/`.

**OpenOCD corresponding source for CLion and VS Code.** OpenOCD is licensed under GPL-2.0-or-later. We distribute the modified OpenOCD executable under GPLv3 (see `native/vendor/libwdi/COPYING`). Download the complete corresponding source free of charge from [EmberProbe releases](https://github.com/BakeSheep/EmberProbe-MCU-Flash-Debug/releases). Use the tag `v` followed by the version in this runtime's `package.json` (without any IDE platform suffix). Select `emberprobe-openocd-source.tar.gz` next to the platform ZIPs and VSIX files. The CLion plugin change notes also link directly to that archive. Verify it against `source.sha256` in `resources/openocd-targets-manifest.json`. The archive includes OpenOCD and submodule sources, dependency source inputs, patches and build recipes. See `docs/design/openocd-build.md` for platform-specific rebuild instructions.

The extension includes the unmodified Windows and Linux x64 `xrdap-ffi` libraries from XRDAP-Host 0.6.4 by Jiu-xiao and contributors, under the Apache License 2.0. The [source revision](https://github.com/Jiu-xiao/XRDAP-Host/tree/07cc6f69c128da5fb55595ce2e286e254fd24ee9) and [upstream build](https://github.com/Jiu-xiao/XRDAP-Host/actions/runs/46668471602) produced the libraries with `cargo build --release -p xrdap-ffi`. `resources/xrdap/manifest.json` records the Cargo lock digest, build artifacts and library hashes. `resources/xrdap/LICENSE` contains the upstream license. `resources/xrdap/THIRD_PARTY_LICENSES.txt` records the bundled Rust dependencies and their license and copyright texts.

The Windows driver helper dynamically loads libwdi 1.5.1 (GNU LGPL v3 or later). The exact upstream revision is `9b23b82a2dd1cbffc16d46c212f92c6bf8c0c602`. Its source is vendored in `native/vendor/libwdi/` (with unused sample applications, upstream CI workflows, and release scripts removed); EmberProbe generates `msvc/config.h` from `msvc/config.h.in` to embed only WinUSB support and use a local WDK redistributable path. The LGPL and accompanying GPL terms are in `native/vendor/libwdi/COPYING-LGPL` and `native/vendor/libwdi/COPYING`. The dedicated EmberProbe helper source is in `native/driver-helper/` and remains under EmberProbe's MIT license. To use a modified libwdi, rebuild the DLL and helper from these sources; the helper's generated `libwdi_hash.h` pins the chosen DLL bytes for elevated loading. `scripts/build-driver-helper.ps1` and `scripts/sign-driver-helper.ps1` document the build and signing sequence, and may be run with your own signing certificate.

The bundled archives additionally contain 52 EmberProbe compatibility wrappers and 5 target helpers under GPL-2.0-or-later. They source the original OpenOCD target scripts without adding flash drivers. Reviewable wrapper sources are in `resources/openocd-targets/target/`; `resources/openocd-targets-manifest.json` and the archived `distro-info/emberprobe-targets.json` record canonical script URLs, reviewed build/source identities and wrapper hashes. See `docs/design/openocd-build.md` for the mappings and rebuild procedure.

All OpenOCD archives also contain three STM32C5 flash loaders (`openocd/scripts/flash_loaders/stm32c5/*.xldr`), Copyright STMicroelectronics, distributed unmodified under the BSD 3-Clause License from the `stm32c5xx-dfp` repository (tag 2.1.0, commit `a5f65bc64535cfa723e9d25f58d7ce23d0937aed`). Only the file names were changed to drop shell-glob brackets. The upstream license text accompanies them as `LICENSE.html`; reviewable copies and source URLs are in `resources/openocd-targets/flash_loaders/stm32c5/` and `resources/openocd-targets-manifest.json`.

## ISC License

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

## MIT License (`minizlib`, `fast-xml-parser`, `yauzl`, and listed dependencies)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## BSD 3-Clause License (`fast-uri`)

Copyright (c) 2011-2021, Gary Court until https://github.com/garycourt/uri-js/commit/a1acf730b4bba3f1097c9f52e7d9d3aba8cdcaae
Copyright (c) 2021-present The Fastify team <https://github.com/fastify/fastify#team>
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

- Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
- Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
- The names of any contributors may not be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDERS AND CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

## Apache License 2.0 (`eslint-visitor-keys`)

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "{}"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright contributors

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

## Independent debugger

`@vscode/debugadapter` 1.68.0 and `@vscode/debugprotocol` — MIT, Copyright Microsoft Corporation.

The MI C-string decoder is adapted from Cortex-Debug `src/backend/mi_parse.ts`; the MI command flow references `src/backend/mi2/mi2.ts` and `src/gdb.ts`. Reference: Cortex-Debug 1.13.0-pre10, commit `d8b7f6cb1e87ab47792a06f043bc7fa395f856b4`. No upstream extension runtime is included.

Copyright 2017-2023 Marcel Ball

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
