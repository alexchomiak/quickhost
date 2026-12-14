const form = document.querySelector('form')!;
const output = document.querySelector('output')!;
form.addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const response = await fetch('/api/estimate', {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({text: new FormData(form).get('text')})});
    const result = await response.json();
    if (!response.ok || typeof result.gzipBytes !== 'number') throw new Error('Unable to estimate size.');
    output.value = `${result.inputBytes} bytes → ${result.gzipBytes} gzip bytes`;
  } catch (error) { output.value = (error as Error).message; }
});
