// Intentionally empty of chrome.* APIs.
document.addEventListener('DOMContentLoaded', () => {
  const p = document.querySelector('p');
  if (p) p.textContent = 'hello from popup';
});
