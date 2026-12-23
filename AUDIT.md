# Audit report

Branch `claude/repo-audit`, from 21af3d7 (`main`). Nothing was merged or deployed.

## Result

The code was in good shape, but had one serious problem: a single odd request could stop the
server. That and 15 other bugs are fixed. **The branch looks safe to merge once you have printed
one label on the real printer**, which I could not do. Against the fake printer, six varied jobs
(sections, icons, photo, copies, batch, image API) are byte for byte what `main` sends.

The repo is plain JavaScript; there is no Python or TypeScript in it.

**Most valuable changes**

- **The server no longer crashes on a bad request.** Opening `http://server:8765//` was enough.
- **The printer is not left locked** when the container stops mid-print with the browser closed.
  Checked with a real `docker stop`.
- **Cancel works** while a label is being prepared, when the printer has stopped answering, and
  after Disconnect. Before, it was greyed out or did nothing in those cases. It does **not** stop
  labels already sent to the printer; see "Found on the real printer".
- **Typing 1000 in Copies prints 99, not 1000.** The box shows the number that will be printed.
- **Big phone photos stay in the batch.** Over about 3 MB they were dropped, and the batch printed
  without the picture.
- **Repeat visits load 4 KB instead of 647 KB** (page plus icon picker, in Chromium).

**Commits to look at yourself**

- `2c60584`: reworks what happens between pressing Print and sending the job.
- `50cffdf`: changes the shutdown order.
- `b0bf2b4`: the one deliberate change in what gets printed (more than 99 copies).

**When you are home:** print a label, cancel one midway, print a batch of two, and switch the
printer off while connected (the printer line should say "No response" within about 20 seconds).

## Proposals

Decided on 2026-12-23: 4 is done, 1 to 3 are left for later.

1. **Block other websites from printing.** There is no login, and I confirmed that any web page
   open in your browser can make the server print. *Recommend: yes*, refuse API requests that come
   from another site. It is small, but it changes who may use the API. For printing from outside
   your home, use a VPN such as Tailscale or a proxy with a login; do not open the port.
2. **Make long prints survive a lost connection.** The browser waits on one request until the
   label is out. If the phone locks or a proxy times out, the page says "failed" while the label
   still prints, so you may print it twice. *Recommend: yes, next*. It needs an API change.
3. **Check when the printer counts a job as done.** The server trusts the printer's page counter.
   If the counter keeps its value from the previous job, the session could close too early.
   *Recommend: print the same label twice at home.* If the log says "Print finished" before the
   second one is out, this needs a fix.
4. **CI: done.** `npm test` runs on Node 18 and 22, and a new job runs `npm run test:ui`.

## Found on the real printer

Tested afterwards on the SR5900P (12 mm tape, Wi-Fi) at `34ab319`: double-clicking Print sent one
job, a batch of two survived a reload and printed, and 1000 copies became 99. Two things are open:

- **Cancel cannot stop labels that were already sent.** Five copies, cancelled after about 4 s, all
  came out while the page said "Print cancelled". The server only stops waiting; nothing tells the
  printer to stop. `main` has the same code. The printer was not left locked. *Decided:* that is
  fine as long as the page says so; it does since the follow-up in PR 11.
- **`npm test` fails on Windows** in the new "stopping the server mid-print" test, because Windows
  has no SIGTERM to send. The shutdown itself works there.

## Checks

| | Start | End |
|---|---|---|
| `npm test` | 190 pass | 203 pass, also on Node 18 |
| `npm run test:ui` (new; Chromium + fake printer) | – | 12 pass |
| Docker image | not built | builds, starts, stops cleanly |
| Known vulnerabilities / secrets in git history | – | none / none |

There is no linter, type check or build step. **Not verified:** switching the real
printer off while connected, Bluetooth, Safari and Firefox.

---

# Details

## Fixed

Each fix has a test that failed before it and passes after it, except where noted.

| Finding | Commit |
|---|---|
| `//`, a malformed `Host` header or `?port=99999` stopped the server process | `3b0c91d` |
| Cancel ignored while the printer does not answer (until 80 s for one label, 34 min for 99) | `8d34509` |
| Two saves at once (double click on Save printer): the second failed with ENOENT | `a49d1b1` |
| A 570 KB PNG sent to the image API unpacked to 1.2 GB of memory | `70e5322` |
| SIGTERM mid-print with no browser connected left the printer locked | `50cffdf` |
| `?printer=<name>&port=…` looked the name up as a host name | `315645d` |
| Every visit downloaded everything; most files went out uncompressed | `041fda3` |
| Port already in use: stack trace instead of a message | `6093f34`, `f4a556d` (wording, no test) |
| Print pressed twice while icons load sent two jobs and unlocked the buttons mid-print | `2c60584` |
| Batch item with an icon showed "Cannot print on this tape width" after a reload | `c10e084` |
| A slow batch redraw overwrote a newer one, mixing up thumbnails and lengths | `c10e084` |
| Copies and Sets accepted more than 99 | `b0bf2b4` |
| Photos over about 3 MB left out of the batch and lost on reload | `61ecb9b` |
| Print settings and batch changes made while the page loads were reset | `91c8375` |
| A Bluetooth device name could put HTML into the page | `a62e97a` |
| Printer line kept saying "Idle" after the printer went silent; a log line every 15 s | `bae03a3` |
| Cancel did nothing after Disconnect | `eb1f969` |

Note for commit-by-commit review: in `8d34509` and `a49d1b1` the new Cancel test sits inside
another test by mistake. `70e5322` puts it right. The tests pass in all three.

## Looked at and left alone

- **Drawing speed:** a keystroke redraws in under 1 ms (5 ms with a 4 MB photo). Building a job of
  99 long labels takes 22 ms.
- **File access:** only the page's own files are served. There is now a test for this.
- **`npm test`:** running the files in parallel saved nothing worth its harder-to-read output.
- **Bluetooth:** the code comes unchanged from the upstream project and cannot be tested here. Two
  things for whoever has the hardware: `waitStatus()` can miss a status that arrives before the
  send request returns, and `rfcommAvailable`, `RfcommTransport.available` and `HELPER_PATHS` are
  not used anywhere else.
- **`app/main.js`** is long (about 1,900 lines), but it is sectioned and readable. Splitting it
  would be a matter of taste.
