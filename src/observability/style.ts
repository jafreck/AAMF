export const style = `
:root{color-scheme:light dark;--bg:#f5f6f8;--panel:#fff;--panel2:#eef1f5;--fg:#18202c;--muted:#65708a;--line:#d5dbe5;--accent:#6040e8;
--done:#17996a;--running:#2a74e0;--failed:#d03c3c;--interrupted:#cc8010;--ready:#6f7d94;--waiting:#a3adbd}
@media (prefers-color-scheme:dark){:root{--bg:#0e131a;--panel:#151c26;--panel2:#1d2633;--fg:#e5e9f0;--muted:#93a0b5;--line:#2a3545;--accent:#a28cff;
--done:#3fd196;--running:#5ba5ff;--failed:#ff6e6e;--interrupted:#f2ab3e;--ready:#8b99ae;--waiting:#5b697e}}
*{box-sizing:border-box}[hidden]{display:none!important}
html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
button,input{font:inherit;color:inherit}
.s-done,.t-ok,.c-ok{--c:var(--done)}.s-running,.t-run,.c-run{--c:var(--running)}.s-failed,.t-bad,.c-bad{--c:var(--failed)}
.s-interrupted,.t-warn,.c-warn{--c:var(--interrupted)}.s-ready{--c:var(--ready)}.s-waiting,.s-unknown,.c-neutral{--c:var(--waiting)}
.s-retried{--c:var(--failed)}
#app{display:flex;flex-direction:column;height:100vh}
.muted{color:var(--muted)}.grow{flex:1}
.top{padding:8px 16px 8px;background:var(--panel);border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.brand strong{font-size:17px;letter-spacing:.02em}
.ident{color:var(--muted);font-size:12.5px;font-variant-numeric:tabular-nums}.ident .link{padding:0}
.live{font-size:12px;border-radius:999px;padding:2px 10px;background:var(--panel2);color:var(--muted)}
.live.run{color:var(--running)}.live.run::before{content:"";display:inline-block;width:7px;height:7px;margin-right:6px;border-radius:50%;background:var(--running);animation:pulse 1.4s infinite}
.live.idle{color:var(--done)}
.totals{display:flex;flex-wrap:wrap;gap:2px 24px;margin:6px 0 8px}
.tot small{display:block;color:var(--muted);font-size:10.5px;line-height:1.3}.tot>small:first-child{text-transform:uppercase;letter-spacing:.05em}
.tot strong{font-size:14px;line-height:1.3;font-variant-numeric:tabular-nums}
.strip{display:flex;flex-wrap:wrap;gap:6px}
.stg{display:flex;align-items:center;gap:6px;white-space:nowrap;text-align:left;border:1px solid var(--line);border-left:4px solid var(--c);background:var(--panel);border-radius:8px;padding:3px 10px;cursor:pointer}
.stg:hover,.stg.sel{background:color-mix(in srgb,var(--c) 10%,var(--panel))}.stg.sel{border-color:var(--accent);border-left-color:var(--c)}
.stg.s-running{border-color:var(--running);background:color-mix(in srgb,var(--running) 8%,var(--panel))}
.stg.s-running .sd{animation:pulse 1.4s infinite}
.stg.phase{border-color:var(--running);background:color-mix(in srgb,var(--running) 10%,var(--panel));cursor:default}
.stg .st-run{color:var(--running);font-weight:600}
.stg .sn{font-weight:600}.stg small{color:var(--muted);font-size:11.5px;white-space:nowrap}
.sd{display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--c);margin-right:6px;flex:none}
.sd.det{background:var(--panel);border:2px solid var(--waiting)}
.stg .sd{margin-right:0}
.toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;padding:8px 16px;border-bottom:1px solid var(--line)}
.tools{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.filter-bar{flex:1;min-width:260px}
.seg{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--panel)}
.seg button{border:0;background:none;padding:5px 13px;cursor:pointer}.seg button+button{border-left:1px solid var(--line)}
.seg button.on{background:var(--accent);color:#fff}
.btn{border:1px solid var(--line);background:var(--panel);border-radius:8px;padding:5px 11px;cursor:pointer;text-decoration:none;display:inline-block;line-height:1.4}
.btn:hover{border-color:var(--accent)}.btn.icon{width:30px;padding:5px 0;text-align:center}.btn.on{background:var(--accent);border-color:var(--accent);color:#fff}
.search{border:1px solid var(--line);background:var(--panel);border-radius:8px;padding:5px 10px;min-width:190px}
.search:focus,.ledger-search:focus{outline:2px solid var(--accent);outline-offset:-1px}
.filters{display:flex;flex-wrap:wrap;gap:5px}
.chip{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:1px 9px;font-size:12px;line-height:1.6;white-space:nowrap;
border:1px solid color-mix(in srgb,var(--c,var(--waiting)) 45%,var(--line));background:color-mix(in srgb,var(--c,var(--waiting)) 13%,var(--panel));color:var(--fg)}
.chip.fl{cursor:pointer}.chip.fl.on{background:var(--c);border-color:var(--c);color:#fff}
.main{flex:1;display:flex;min-height:0}.area{flex:1;position:relative;min-width:0;background:var(--bg)}
.area>.graph,.area>.timeline-host,.area>.ledger{position:absolute;inset:0}
.timeline-host>.timeline-view{position:absolute;inset:0}
.rf-wrap{--xy-background-color:var(--bg);--xy-background-pattern-dots-color-default:color-mix(in srgb,var(--muted) 28%,transparent);
--xy-minimap-background-color-default:var(--panel);--xy-minimap-mask-background-color-default:color-mix(in srgb,var(--bg) 70%,transparent);
--xy-controls-button-background-color-default:var(--panel);--xy-controls-button-background-color-hover-default:var(--panel2);
--xy-controls-button-color-default:var(--fg);--xy-controls-button-border-color-default:var(--line);
--xy-attribution-background-color:color-mix(in srgb,var(--panel) 80%,transparent)}
.rf-wrap .react-flow__edges{position:absolute;top:0;left:0;width:100%;height:100%;overflow:visible}
.rf-wrap .react-flow__edges svg{overflow:visible;width:1px;height:1px}
.rf-wrap .react-flow__node{background:none;border:0;padding:0;box-shadow:none;cursor:pointer}
.rf-wrap .react-flow__minimap{border:1px solid var(--line);border-radius:8px;overflow:hidden;right:12px;bottom:12px;margin:0}
.rf-wrap .react-flow__controls{border:1px solid var(--line);border-radius:8px;overflow:hidden;box-shadow:none;left:12px;bottom:auto;top:12px}
.rf-wrap .react-flow__attribution{color:var(--muted);font-size:10px}
.rf-wrap .react-flow__attribution a{color:var(--muted)}
.rf-defs{position:absolute;width:0;height:0;pointer-events:none;overflow:hidden}
.rf-handle{opacity:0!important;pointer-events:none!important;width:2px!important;height:2px!important;min-width:0!important;min-height:0!important;border:0!important}
.rf-lot{position:relative;border:1.2px dashed color-mix(in srgb,var(--muted) 45%,var(--line));border-radius:10px;background:color-mix(in srgb,var(--muted) 4%,transparent);pointer-events:none}
.rf-lot-title{position:absolute;top:4px;left:10px;color:var(--muted);font:600 11px system-ui,sans-serif}
.rf-frame{position:relative;border:1.3px solid color-mix(in srgb,var(--c) 42%,var(--line));border-radius:12px;background:color-mix(in srgb,var(--c) 5%,var(--panel));overflow:hidden;display:flex;flex-direction:column}
.rf-frame.open{background:color-mix(in srgb,var(--c) 3%,var(--bg))}
.rf-frame.sel{border-color:var(--accent);border-width:2.5px}
.rf-frame.lin{border-color:var(--accent);border-width:1.8px;background:color-mix(in srgb,var(--accent) 7%,var(--panel))}
.rf-frame-head{position:relative;display:flex;align-items:center;gap:8px;padding:0 10px 0 14px;background:color-mix(in srgb,var(--c) 11%,var(--panel))}
.rf-frame-body{display:flex;flex-direction:column;gap:4px;padding:8px 12px 8px 16px;flex:1;justify-content:space-between}
.rf-bar{position:absolute;left:0;top:0;bottom:0;width:5px;border-radius:2.5px;background:var(--c)}
.rf-bar-group{width:6px;border-radius:3px}
.rf-frame.s-running>.rf-bar,.rf-step.s-running>.rf-bar{animation:pulse 1.4s infinite}
.rf-row{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.rf-foot{margin-top:auto}
.rf-right{text-align:right}
.rf-title{color:var(--fg);font:600 13px system-ui,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rf-step-title{color:var(--fg);font:600 12.5px system-ui,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rf-sub{color:var(--muted);font:11px system-ui,sans-serif;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rf-state{color:var(--c);font:700 10.5px system-ui,sans-serif;text-transform:uppercase;letter-spacing:.04em;flex:none}
.rf-toggle{margin-left:auto;width:24px;height:22px;border:1px solid var(--line);border-radius:5px;background:var(--panel2);color:var(--fg);cursor:pointer;line-height:1;padding:0;flex:none}
.rf-toggle:hover{border-color:var(--accent)}
.rf-progress{height:6px;border-radius:3px;background:var(--line);overflow:hidden}
.rf-progress>i{display:block;height:100%;background:var(--c);border-radius:3px}
.rf-progress-open{position:absolute;left:14px;right:14px;bottom:3px;height:3px}
.rf-step{position:relative;border:1.2px solid color-mix(in srgb,var(--c) 38%,var(--line));border-radius:8px;background:var(--panel);overflow:hidden;display:flex;flex-direction:column}
.rf-step.s-running{border-color:var(--running);border-width:1.8px}
.rf-step.s-failed{border-color:var(--failed)}
.rf-step.lin{border-color:var(--accent);border-width:1.8px}
.rf-step.sel{border-color:var(--accent);border-width:2.5px}
.rf-step-body{display:flex;flex-direction:column;gap:2px;padding:6px 8px 6px 12px;flex:1;min-width:0}
.rf-badges{display:inline-flex;gap:4px;font:700 11px system-ui,sans-serif;flex:none}
.rf-dots{display:inline-flex;align-items:center;gap:4px}
.d-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--c)}
.d-dot.t-run{animation:pulse 1.4s infinite}
.d-dot.det{background:var(--panel);border:1.5px solid var(--c)}
.rf-lore-mod{position:relative;border:1.2px solid var(--line);border-radius:10px;background:color-mix(in srgb,var(--panel2) 55%,transparent);overflow:hidden}
.rf-lore-mod.cycle{border-color:var(--interrupted);border-width:1.8px}
.rf-lore-mod.sel{border-color:var(--accent);border-width:2.4px}
.rf-lore-mod-head{display:flex;align-items:center;justify-content:space-between;gap:8px;height:32px;padding:0 12px;background:color-mix(in srgb,var(--panel2) 95%,var(--panel))}
.rf-lore-file{--c:var(--ready);position:relative;border:1.2px solid color-mix(in srgb,var(--muted) 42%,var(--line));border-radius:8px;background:var(--panel);overflow:hidden;display:flex;flex-direction:column}
.rf-lore-file.entry{--c:var(--running)}
.rf-lore-file.cycle,.rf-lore-file.split{--c:var(--interrupted)}
.rf-lore-file.broken{--c:var(--failed)}
.rf-lore-file.lin{border-color:var(--accent);border-width:1.8px}
.rf-lore-file.sel{border-color:var(--accent);border-width:2.5px}
.legend{position:absolute;left:12px;bottom:10px;display:flex;flex-wrap:wrap;gap:3px 14px;max-width:calc(100% - 250px);padding:5px 10px;border:1px solid var(--line);
border-radius:8px;background:color-mix(in srgb,var(--panel) 90%,transparent);font-size:11.5px;color:var(--muted);pointer-events:none;z-index:3}
.legend span{display:inline-flex;align-items:center}.legend b{margin-right:5px}.legend .hint{flex-basis:100%}
.graph{overflow:hidden;cursor:grab;user-select:none;outline:none;touch-action:none;
background-image:radial-gradient(color-mix(in srgb,var(--muted) 28%,transparent) 1px,transparent 1px);background-size:24px 24px}
.graph.panning{cursor:grabbing}
.minimap{position:absolute;right:12px;bottom:12px;width:200px;height:130px;border:1px solid var(--line);border-radius:8px;background:var(--panel);opacity:.96;cursor:pointer}
.f,.n{cursor:pointer}.f .fr{fill:color-mix(in srgb,var(--c) 5%,var(--panel));stroke:color-mix(in srgb,var(--c) 42%,var(--line));stroke-width:1.3}
.f.open .fr{fill:color-mix(in srgb,var(--c) 3%,var(--bg))}.f .fh{fill:color-mix(in srgb,var(--c) 11%,var(--panel))}
.f .bar,.n .bar{fill:var(--c)}.pt{fill:var(--line)}.pf{fill:var(--c)}
.ft{fill:var(--fg);font:600 13px system-ui,sans-serif}.fs{fill:var(--muted);font:11px system-ui,sans-serif;font-variant-numeric:tabular-nums}
.st{fill:var(--c);font:700 10.5px system-ui,sans-serif;text-transform:uppercase;letter-spacing:.04em}
.n .card{fill:var(--panel);stroke:color-mix(in srgb,var(--c) 38%,var(--line));stroke-width:1.2}
.n.s-running .card{stroke:var(--running);stroke-width:1.8}.n.s-failed .card{stroke:var(--failed)}
.s-running>.bar{animation:pulse 1.4s infinite}
.nt{fill:var(--fg);font:600 12.5px system-ui,sans-serif}.nb{font:700 11px system-ui,sans-serif}
.b-retry{color:var(--failed);fill:var(--failed);font-weight:700}.b-fan{color:var(--accent);fill:var(--accent);font-weight:700}
.d{fill:var(--c)}.d.t-run{animation:pulse 1.4s infinite}.d.det{fill:var(--panel);stroke:var(--c);stroke-width:1.5}
.n.lin .card,.f.lin .fr{stroke:var(--accent);stroke-width:1.8}.f.lin .fr{fill:color-mix(in srgb,var(--accent) 7%,var(--panel))}
.n.sel .card,.f.sel .fr{stroke:var(--accent);stroke-width:2.6}.dim,.fade{opacity:.2}
.labels{pointer-events:none}.lab{paint-order:stroke;stroke:var(--bg);stroke-width:3px;stroke-linejoin:round}
.w{fill:none;stroke:color-mix(in srgb,var(--muted) 55%,var(--line));stroke-width:1.4}.w.open{stroke-dasharray:5 4}.w.in{stroke-width:1.2}
.w.hot{stroke:var(--accent);stroke-width:2.4;stroke-dasharray:none}.ah{fill:color-mix(in srgb,var(--muted) 65%,var(--line))}
.lot .lr{fill:color-mix(in srgb,var(--muted) 4%,transparent);stroke:color-mix(in srgb,var(--muted) 45%,var(--line));stroke-width:1.2;stroke-dasharray:4 4}
.lot .lt{fill:var(--muted);font:600 11px system-ui,sans-serif}
.notice{position:absolute;top:12px;left:50%;transform:translateX(-50%);z-index:4;padding:4px 12px;border:1px solid var(--line);border-radius:999px;
background:var(--panel);font-size:12px;color:var(--muted);pointer-events:none;opacity:0;transition:opacity .15s}
.notice.busy{opacity:1;transition-delay:.3s}.notice.shown{opacity:1}.notice.error{opacity:1;color:var(--failed);border-color:var(--failed)}
.lm,.lf{cursor:pointer}.lm .lmr{fill:color-mix(in srgb,var(--panel2) 55%,transparent);stroke:var(--line);stroke-width:1.2}
.lm .lmh{fill:color-mix(in srgb,var(--panel2) 95%,var(--panel))}.lm.cycle .lmr{stroke:var(--interrupted);stroke-width:1.8}
.lm.sel .lmr{stroke:var(--accent);stroke-width:2.4}
.lf .lfr{fill:var(--panel);stroke:color-mix(in srgb,var(--muted) 42%,var(--line));stroke-width:1.2}.lf .bar{fill:var(--ready)}
.lf.entry .bar{fill:var(--running)}.lf.cycle .bar,.lf.split .bar{fill:var(--interrupted)}.lf.broken .bar{fill:var(--failed)}
.lf.lin .lfr{stroke:var(--accent);stroke-width:1.8}.lf.sel .lfr{stroke:var(--accent);stroke-width:2.5}
.lw{fill:none;stroke:color-mix(in srgb,var(--muted) 55%,var(--line));stroke-width:1.4}.lw.type{stroke-dasharray:4 3}
.lw.cycle{stroke:var(--interrupted);stroke-width:1.8}.lw.broken{stroke:var(--failed);stroke-dasharray:5 3;stroke-width:1.8}
.lw.hot{stroke:var(--accent);stroke-width:2.4;stroke-dasharray:none}
.ah-cycle{fill:var(--interrupted)}.ah-break{fill:var(--failed)}
.mw{fill:none;stroke:color-mix(in srgb,var(--muted) 50%,var(--line));stroke-width:1.5}
.mw-split{stroke:var(--interrupted);stroke-dasharray:5 3}.mw-seam-break{stroke:var(--failed);stroke-dasharray:4 3;stroke-width:1.8}
.mw-task{stroke:color-mix(in srgb,var(--accent) 45%,var(--line));stroke-width:1.2}
.mw.hot{stroke:var(--accent);stroke-width:2.4;stroke-dasharray:none}
.tg rect{fill:var(--panel2);stroke:var(--line)}.tg text{fill:var(--fg);font:12px system-ui,sans-serif}.tg{cursor:pointer}.tg:hover rect{stroke:var(--accent)}
@keyframes pulse{50%{opacity:.45}}
.timeline-view{background:var(--bg)}.tl-scroll{position:absolute;inset:0;overflow-x:hidden;overflow-y:auto}
.tl-sizer{position:absolute;top:0;left:0;width:1px;pointer-events:none}.tl-canvas{position:sticky;top:0;display:block;cursor:default;touch-action:none}
.tl-canvas.panning{cursor:grabbing!important}
.tip{position:absolute;z-index:5;pointer-events:none;max-width:290px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel);
box-shadow:0 6px 18px rgba(0,0,0,.18);font-size:12px}.tip strong{display:block}
.inspector{width:min(470px,46vw);flex:none;display:flex;flex-direction:column;min-height:0;border-left:1px solid var(--line);background:var(--panel)}
.ih{padding:12px 14px 10px;border-bottom:1px solid var(--line)}.ih h2{margin:0;font-size:16px;overflow-wrap:anywhere}
.ih-row{display:flex;align-items:center;justify-content:space-between;gap:8px}.ih-row.sub{justify-content:flex-start;margin-top:7px;flex-wrap:wrap}
.x{border:0;background:none;font-size:22px;line-height:1;color:var(--muted);cursor:pointer;padding:0 4px}.x:hover{color:var(--fg)}
.tabs{display:flex;border-bottom:1px solid var(--line)}
.tabs button{flex:1;border:0;border-bottom:2px solid transparent;background:none;padding:8px 4px;color:var(--muted);cursor:pointer}
.tabs button.on{color:var(--fg);font-weight:600;border-bottom-color:var(--accent)}
.count{margin-left:6px;padding:0 6px;border-radius:999px;background:var(--panel2);font-size:11px}
.ib{flex:1;overflow:auto;padding:12px 14px 40px}
.stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.stat{padding:8px 10px;border-radius:8px;background:var(--panel2)}.stat .sl{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.stat strong{font-size:15px;font-variant-numeric:tabular-nums}.stat small{display:block;color:var(--muted);font-size:11.5px}
.pane h3{margin:16px 0 6px;font-size:11.5px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.chips,.links{display:flex;flex-wrap:wrap;gap:5px;align-items:center}.chips{margin-top:6px}
.link{display:inline-flex;align-items:center;border:0;background:none;color:var(--accent);padding:2px 4px;cursor:pointer;text-align:left}.link:hover{text-decoration:underline}
.steps{list-style:none;margin:0;padding:0}.steps li{display:flex;gap:8px;align-items:center;padding:2px 0}.steps li .muted{margin-left:auto;font-size:12px;white-space:nowrap}
.note{margin:0 0 10px;padding:8px 10px;border-radius:8px;background:var(--panel2);color:var(--muted);font-size:13px}.note.bad{color:var(--failed)}
.timeline{list-style:none;margin:0 0 12px 6px;padding:0 0 0 14px;border-left:2px solid var(--line)}
.at{position:relative;margin:0 0 14px;padding-left:8px}
.rail{position:absolute;left:-23px;top:5px;width:10px;height:10px;border-radius:50%;background:var(--c);border:2px solid var(--panel)}
.rail.det{background:var(--panel);border:2px solid var(--c)}
.at-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.at-head .muted{font-size:12px;font-variant-numeric:tabular-nums}
.meter{flex:1;min-width:36px;height:4px;border-radius:2px;background:var(--panel2);overflow:hidden}.meter i{display:block;height:100%;background:var(--c)}
.fan{margin-top:7px;padding:6px 8px;border:1px dashed color-mix(in srgb,var(--accent) 55%,var(--line));border-radius:8px;background:color-mix(in srgb,var(--accent) 6%,var(--panel))}
.fl{display:block;font-size:12px;font-weight:600;color:var(--accent)}
.pre{margin-top:7px}.pre .pl{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.pre pre{margin:2px 0 0;max-height:300px;overflow:auto;padding:8px 10px;border-radius:6px;background:var(--panel2);font:11.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.sec{margin:0 0 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg)}
.sec>summary{cursor:pointer;padding:7px 10px;font-weight:600;display:flex;align-items:center;gap:4px}.sec>summary .muted{font-weight:400}
.sec>:not(summary){margin-left:10px;margin-right:10px}.sec>:last-child{margin-bottom:10px}
.agent,.gate{margin-top:8px;padding-top:8px;border-top:1px solid var(--line)}.sec>.timeline{margin-top:8px}
.ag-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.call{display:flex;align-items:center;gap:8px;margin-top:4px;font-size:12px}
.summary{margin:6px 0 0}.raw{margin-top:6px}.raw>summary{cursor:pointer;color:var(--muted);font-size:12px}
.ledger{overflow:auto;padding:10px 16px 40px}
.ledger-bar{position:sticky;top:-10px;z-index:2;display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:10px 0 8px;background:var(--bg)}
.ledger-tabs{display:flex;gap:4px;flex-wrap:wrap}.ledger-tabs button{border:1px solid var(--line);background:var(--panel);border-radius:8px;padding:5px 12px;cursor:pointer}
.ledger-tabs button.on{background:var(--accent);border-color:var(--accent);color:#fff}
.ledger-search{flex:1;min-width:180px;border:1px solid var(--line);background:var(--panel);border-radius:8px;padding:6px 10px}
.ledger-note{margin:2px 0 8px;font-size:12px}.lt h3{margin:18px 0 6px;font-size:14px}
.scroll{overflow:auto;max-height:55vh;border:1px solid var(--line);border-radius:8px;background:var(--panel)}
table{border-spacing:0;width:100%;font-size:13px;text-align:left}
td,th{padding:5px 11px;border-bottom:1px solid var(--line);white-space:nowrap;max-width:32ch;overflow:hidden;text-overflow:ellipsis}
th{position:sticky;top:0;background:var(--panel2);z-index:1}tr:hover td{background:color-mix(in srgb,var(--accent) 6%,transparent)}
td.bad{color:var(--failed);font-weight:700}.view{border:1px solid var(--line);background:var(--panel);border-radius:6px;padding:1px 8px;cursor:pointer;font-size:12px}
.more{margin-top:8px}
dialog.record{width:min(92vw,900px);max-height:86vh;overflow:auto;border:1px solid var(--line);border-radius:10px;background:var(--panel);color:var(--fg)}
dialog.record::backdrop{background:rgba(0,0,0,.5)}dialog.record pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}
@media (max-width:1280px){.legend .hint{display:none}}
@media (max-width:900px){.main{flex-direction:column}.inspector{width:auto;height:46vh;border-left:0;border-top:1px solid var(--line)}.legend{max-width:calc(100% - 24px);bottom:150px}}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}
`;
