// Inline stylesheet. Colours are chosen for WCAG AA contrast in both schemes; status is always also shown as text.

export const STYLES = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--muted:#555;--line:#c8c8c8;--panel:#f5f5f3;--pass:#0b6b2e;--fail:#a4161a;--warn:#7a4f00;--focus:#0645ad}
@media (prefers-color-scheme:dark){:root{--bg:#121416;--fg:#e8e8e8;--muted:#b4b4b4;--line:#3d4146;--panel:#1b1e21;--pass:#5fd38d;--fail:#ff8f94;--warn:#f0c060;--focus:#8ab4f8}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.skip{position:absolute;left:-999px;top:0;background:var(--bg);color:var(--fg);padding:.5rem 1rem;border:2px solid var(--focus)}
.skip:focus{left:0;z-index:10}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
header,main,footer{max-width:62rem;margin:0 auto;padding:0 1rem}
header{padding-top:1.5rem;border-bottom:2px solid var(--fg);padding-bottom:1rem}
h1{font-size:1.75rem;margin:.25rem 0}
h2{font-size:1.3rem;margin:2rem 0 .5rem;padding-bottom:.25rem;border-bottom:1px solid var(--line)}
h3{font-size:1.05rem;margin:1.25rem 0 .25rem}
p,li{max-width:70ch}
nav ul{display:flex;flex-wrap:wrap;gap:.25rem 1.25rem;list-style:none;padding:0;margin:.5rem 0 0}
a{color:var(--focus)}
.verdict{display:inline-block;font-weight:700;border:2px solid currentColor;padding:.05rem .6rem;border-radius:.25rem}
.verdict.pass,.pass{color:var(--pass)}
.verdict.fail,.fail,.error{color:var(--fail)}
.skipped,.warn{color:var(--warn)}
.status{font-weight:700;white-space:nowrap}
.muted{color:var(--muted)}
dl{display:grid;grid-template-columns:repeat(auto-fill,minmax(13rem,1fr));gap:.5rem 1.5rem;margin:.5rem 0}
dl div{border-left:3px solid var(--line);padding-left:.6rem}
dt{font-size:.8rem;color:var(--muted);text-transform:uppercase;letter-spacing:.03em}
dd{margin:0;font-variant-numeric:tabular-nums}
.scroll{overflow-x:auto;margin:.5rem 0}
table{border-collapse:collapse;width:100%;font-size:.9rem}
caption{text-align:left;font-weight:600;padding:.25rem 0;color:var(--muted)}
th,td{border:1px solid var(--line);padding:.3rem .55rem;text-align:left;vertical-align:top}
thead th{background:var(--panel)}
.num{text-align:right;font-variant-numeric:tabular-nums}
details.case{border:1px solid var(--line);border-radius:.25rem;margin:.5rem 0;padding:0 .75rem}
details.case>summary{cursor:pointer;padding:.5rem 0;font-weight:600}
details.case[open]>summary{border-bottom:1px solid var(--line);margin-bottom:.5rem}
pre{background:var(--panel);border:1px solid var(--line);padding:.6rem;overflow:auto;white-space:pre-wrap;word-break:break-word;font:.85rem/1.4 ui-monospace,Menlo,Consolas,monospace;max-height:24rem}
.note{border-left:4px solid var(--warn);background:var(--panel);padding:.4rem .75rem;margin:.75rem 0}
footer{margin:2rem auto;color:var(--muted);font-size:.85rem}
@media print{.skip,nav{display:none}details.case>*{display:block}pre{max-height:none}body{font-size:11pt}}
`;
