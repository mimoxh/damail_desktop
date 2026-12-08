# Third-Party Notices & License Attribution

DaMail Desktop (`mimoxh/damail_desktop`) is an unofficial community Windows desktop derivative built on top of DaMail.

## Upstream Project

- **Project**: DaMail (`https://github.com/gopkg-dev/damail`)
- **Copyright**: `Copyright (c) 2026 Karen`
- **License**: MIT License (full license text preserved verbatim in repository root `../LICENSE`)

## Desktop Client Core Dependencies

The Windows desktop client (`desktop/`) uses the following open-source libraries:

- **Tauri v2** (`tauri`, `tauri-build`, `tauri-plugin-single-instance`, `tauri-plugin-notification`, `tauri-plugin-autostart`, `tauri-plugin-global-shortcut`) — Apache-2.0 OR MIT
- **Hyper / hyper-util / http / http-body-util / bytes / futures-util** — MIT OR Apache-2.0
- **Serde & serde_json** — Apache-2.0 OR MIT
- **Reqwest / Tokio / rand / base64** — MIT OR Apache-2.0
- **Url / percent-encoding / regex / png / arboard** — Apache-2.0 OR MIT
- **windows-rs (`windows`) / webview2-com / winreg / tauri-winrt-notification** — Apache-2.0 OR MIT
- **React 19 / Ant Design 6 / @ant-design/x / React Router / TanStack Query / Tiptap / Vite / TypeScript** — MIT

## Bundled Standalone Local Engine Runtimes (Mode C · Phase 2)

The standalone all-in-one Windows installer bundles unmodified third-party runtimes to run DaMail locally without Docker:

- **Node.js** (`https://nodejs.org`, v22 LTS Windows x64 `node.exe`)
  - **Copyright**: Copyright Node.js contributors and the OpenJS Foundation. All rights reserved.
  - **License**: MIT License (includes V8, libuv, OpenSSL, zlib, nghttp2, ICU, and other open-source components as documented in the official Node.js LICENSE).
- **PostgreSQL 17** (`https://www.postgresql.org`, Windows x64 binary distribution packaged via EnterpriseDB, pruned to core server binaries, loadable modules including `pg_trgm`, character encoding converters, and `share/` assets)
  - **Copyright**: Portions Copyright (c) 1996-2026, The PostgreSQL Global Development Group. Portions Copyright (c) 1994, The Regents of the University of California.
  - **License**: The PostgreSQL License (a liberal open-source license similar to BSD/MIT):
    > Permission to use, copy, modify, and distribute this software and its documentation for any purpose, without fee, and without a written agreement is hereby granted, provided that the above copyright notice and this paragraph and the following two paragraphs appear in all copies.
    >
    > IN NO EVENT SHALL THE UNIVERSITY OF CALIFORNIA BE LIABLE TO ANY PARTY FOR DIRECT, INDIRECT, SPECIAL, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, INCLUDING LOST PROFITS, ARISING OUT OF THE USE OF THIS SOFTWARE AND ITS DOCUMENTATION, EVEN IF THE UNIVERSITY OF CALIFORNIA HAS BEEN ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
    >
    > THE UNIVERSITY OF CALIFORNIA SPECIFICALLY DISCLAIMS ANY WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE. THE SOFTWARE PROVIDED HEREUNDER IS ON AN "AS IS" BASIS, AND THE UNIVERSITY OF CALIFORNIA HAS NO OBLIGATIONS TO PROVIDE MAINTENANCE, SUPPORT, UPDATES, ENHANCEMENTS, OR MODIFICATIONS.
  - Bundled PostgreSQL runtime DLL dependencies include OpenSSL (Apache-2.0), ICU (Unicode License), zlib (zlib License), LZ4 (BSD-2-Clause), Zstandard (BSD-3-Clause), libxml2 (MIT), libiconv / gettext-runtime (LGPL-2.1), and winpthreads (MIT).

## Trademark & Support Separation

DaMail Desktop is a community-maintained desktop client and is not affiliated with or officially endorsed by the upstream `gopkg-dev/damail` maintainers.  
Please direct all Windows desktop client issues, packaging feedback, and feature requests to:
`https://github.com/mimoxh/damail_desktop/issues`
