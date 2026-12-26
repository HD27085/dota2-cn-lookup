export function createPictures({ element, icon, webUrl, Observer = globalThis.IntersectionObserver }) {
  const observer = typeof Observer === 'function' ? new Observer(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !target.dataset.src) continue;
      observer.unobserve(target);
      target.src = target.dataset.src;
      delete target.dataset.src;
    }
  }, { rootMargin: '96px' }) : null;

  function releasePictures(container) {
    if (!observer) return;
    for (const image of container.querySelectorAll('img[data-src]')) {
      observer.unobserve(image);
      // Ignore queued observer callbacks after a search, refresh or route change.
      delete image.dataset.src;
    }
  }

  function picture(container, fallback, src, lazy = false) {
    releasePictures(container);
    container.replaceChildren(icon(fallback));
    const url = webUrl(src, true);
    if (!url) return;
    const image = element('img');
    image.alt = '';
    image.decoding = 'async';
    image.addEventListener('error', () => image.remove(), { once: true });
    if (lazy) {
      image.loading = 'lazy';
      image.fetchPriority = 'low';
      if (observer) {
        image.dataset.src = url;
        container.append(image);
        observer.observe(image);
        return;
      }
    }
    image.src = url;
    container.append(image);
  }
  return { picture, releasePictures };
}
