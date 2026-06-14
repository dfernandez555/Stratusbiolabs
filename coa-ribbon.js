// Site-wide CoA ribbon — appears as a thin dark band at the very top of
// every page where this script is loaded. Reinforces the "HPLC-verified +
// CoA on every batch" trust signal as a permanent fixture, vs the
// disclaimer banner below the nav which scrolls away.
//
// Inject once (idempotent): script runs at DOMContentLoaded via the
// `defer` attribute in the script tag, so document.body is available.
//
// Styles are inlined here so a single drop of <script src="/coa-ribbon.js">
// onto a page gives you the full ribbon — no CSS file to wire up too.
(function injectCoaRibbon() {
  if (document.querySelector('.coa-ribbon')) return; // already present
  if (!document.body) return;

  // Inject styles once
  if (!document.querySelector('style[data-coa-ribbon]')) {
    const s = document.createElement('style');
    s.setAttribute('data-coa-ribbon', '');
    s.textContent = `
      .coa-ribbon {
        background: #1F1B16; color: #EFEAE0;
        padding: 0.6rem 1rem;
        font-family: 'JetBrains Mono', monospace;
        font-size: 0.62rem; letter-spacing: 0.22em;
        text-transform: uppercase; text-align: center;
        display: flex; align-items: center; justify-content: center;
        gap: 0.7rem; flex-wrap: wrap;
        border-bottom: 1px solid rgba(239,234,224,0.12);
        position: relative; z-index: 110;
        padding-top: calc(0.6rem + env(safe-area-inset-top));
      }
      .coa-ribbon .check {
        display: inline-flex; align-items: center; justify-content: center;
        width: 16px; height: 16px;
        background: #4a9a6a; color: #ffffff;
        border-radius: 50%;
        font-size: 0.65rem; font-weight: 700;
        flex-shrink: 0;
      }
      .coa-ribbon .sep { opacity: 0.4; }
      .coa-ribbon a { color: inherit; text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 3px; }
      .coa-ribbon a:hover { color: #ffffff; }
      @media (max-width: 600px) {
        .coa-ribbon { font-size: 0.52rem; padding: 0.55rem 0.8rem; letter-spacing: 0.16em; gap: 0.5rem; }
        .coa-ribbon .check { width: 13px; height: 13px; font-size: 0.55rem; }
      }
    `;
    document.head.appendChild(s);
  }

  // Build the ribbon and stick it at the very top of <body>
  const r = document.createElement('div');
  r.className = 'coa-ribbon';
  r.setAttribute('role', 'note');
  r.innerHTML = '<span class="check">&#10003;</span>' +
                '<span>HPLC-Verified</span>' +
                '<span class="sep">·</span>' +
                '<span>Certificate of Analysis on every batch</span>' +
                '<span class="sep">·</span>' +
                '<a href="/#coaCarousel">View live CoAs &rarr;</a>';
  document.body.insertBefore(r, document.body.firstChild);
})();
