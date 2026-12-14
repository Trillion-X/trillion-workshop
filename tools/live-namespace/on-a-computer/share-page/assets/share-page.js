// The share's page, one thing at a time: the item shown, and under it a strip of every item to pick from. Without this script every
// item is shown in order and each still plays (asking for its bytes only when played); with it, picking an item pauses the others and the address keeps which one (#item-<n>).
(() => {
  const main = document.querySelector('.share-items');
  const items = [...document.querySelectorAll('.share-item')];
  if (!main || !items.length) return;
  // Forward the address to the browser's native media-fragment player.
  // Leave the original download, grant and untimed items alone.
  const fromAddress = () => {
    const match = /^#(?:item-(\d+)&)?t=(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?$/.exec(location.hash);
    const n = Number(match?.[1] ?? /^#item-(\d+)$/.exec(location.hash)?.[1] ?? 0);
    if (n >= items.length) return 0;
    if (match && Number.isFinite(+match[2]) &&
        (!match[3] || (Number.isFinite(+match[3]) && +match[3] > +match[2]))) {
      items[n].querySelectorAll('video,audio').forEach(media => {
        const src = media.getAttribute('src');
        if (!src) return;
        media.preload = 'metadata';
        media.src = src.split('#')[0] + '#t=' + match[2] + (match[3] ? ',' + match[3] : '');
      });
    }
    return n;
  };
  if (items.length === 1) {
    window.addEventListener('hashchange', fromAddress);
    fromAddress();
    return;
  }
  document.documentElement.classList.add('one-at-a-time');
  const strip = document.createElement('nav');
  strip.className = 'share-strip';
  strip.setAttribute('aria-label', 'Items');
  const buttons = items.map(item => {
    const button = document.createElement('button');
    button.type = 'button';
    const thumb = document.createElement(item.dataset.poster ? 'img' : 'span');
    thumb.className = 'thumb';
    if (item.dataset.poster) Object.assign(thumb, { src: item.dataset.poster, alt: '', loading: 'lazy', decoding: 'async' });
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = item.dataset.name || '';
    button.append(thumb, label);
    button.addEventListener('click', () => show(items.indexOf(item), true));
    strip.append(button);
    return button;
  });
  main.after(strip);
  const show = (n, chosen) => {
    items.forEach((item, at) => {
      const shown = at === n;
      item.classList.toggle('is-shown', shown);
      buttons[at].setAttribute('aria-current', shown ? 'true' : 'false');
      // Choosing what is shown is not playback intent: only the shared player decides when to warm its source.
      if (!shown) item.querySelectorAll('video,audio').forEach(media => media.pause());
    });
    if (chosen) {
      history.replaceState(null, '', `#item-${n}`);
      buttons[n].scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  };
  document.addEventListener('keydown', event => {
    if (event.target.closest('input,textarea,select')) return;
    const at = items.findIndex(item => item.classList.contains('is-shown'));
    if (event.key === 'ArrowRight' && at < items.length - 1) show(at + 1, true);
    if (event.key === 'ArrowLeft' && at > 0) show(at - 1, true);
  });
  window.addEventListener('hashchange', () => show(fromAddress(), false));
  show(fromAddress(), false);
})();
