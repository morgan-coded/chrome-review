chrome.tabs.query({}, (tabs) => {
  const ul = document.querySelector('#tabs');
  for (const t of tabs) {
    const li = document.createElement('li');
    li.textContent = t.title ?? t.url ?? String(t.id);
    ul.appendChild(li);
  }
});
