/**
 * The "Show filters / Hide filters" button, as one fixed inline script placed
 * right after the filter panel. Being inline and not a module, it runs before
 * the page is first drawn, so a narrow screen never flashes the open panel.
 * The CSP allows exactly this text through its hash (astro.config.mjs).
 *
 * It shows the button (hidden without JavaScript, when the panel always
 * shows), opens the panel on wide screens or when there are errors, and lets
 * an error summary link reach a field inside a closed panel or section.
 * Plain JavaScript, so astro.config.mjs can import it.
 */
import { createHash } from 'node:crypto';

export const FILTER_TOGGLE_SCRIPT = [
  '(function(){',
  "var b=document.getElementById('filters-toggle'),p=document.getElementById('filters-panel'),l=document.querySelector('.filter-layout');",
  'if(!b||!p||!l)return;',
  "var t=b.querySelector('[data-label]'),c=b.querySelector('[data-count]');",
  "function set(o){p.hidden=!o;b.setAttribute('aria-expanded',o?'true':'false');l.setAttribute('data-filters',o?'open':'closed');t.textContent=o?'Hide filters':'Show filters';if(c)c.hidden=o;}",
  "set(p.hasAttribute('data-keep-open')||matchMedia('(min-width: 60em)').matches);",
  'b.hidden=false;',
  "b.addEventListener('click',function(){set(p.hidden);});",
  "document.addEventListener('click',function(e){",
  'var a=e.target&&e.target.closest?e.target.closest(\'.error-summary a[href^="#"]\'):null;if(!a)return;',
  "var f=document.getElementById(a.getAttribute('href').slice(1));if(!f||!p.contains(f))return;",
  "set(true);for(var d=f.parentElement;d&&d!==p;d=d.parentElement){if(d.tagName==='DETAILS')d.open=true;}",
  'e.preventDefault();f.focus();',
  '});',
  '})();',
].join('');

export const FILTER_TOGGLE_HASH = `sha256-${createHash('sha256').update(FILTER_TOGGLE_SCRIPT, 'utf8').digest('base64')}`;
