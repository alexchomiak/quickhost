const choices = document.getElementById('choices');
const status = document.getElementById('status');
const voter = localStorage.getItem('movie-night-voter') || crypto.randomUUID();
localStorage.setItem('movie-night-voter', voter);

async function results() {
  const response = await fetch('/api/results');
  if (!response.ok) throw new Error('Unable to load the poll.');
  const rows = await response.json();
  choices.replaceChildren(...rows.map(row => {
    const button = document.createElement('button');
    const count = document.createElement('span');
    count.textContent = String(row.total);
    button.append(row.choice, count);
    button.addEventListener('click', async () => {
      try {
        const reply = await fetch('/api/vote', {method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({voter, choice: row.choice})});
        if (!reply.ok || !(await reply.json()).success) throw new Error('Unable to record the vote.');
        status.textContent = 'Vote saved.';
        await results();
      } catch (error) { status.textContent = error.message; }
    });
    return button;
  }));
}
results().catch(error => { status.textContent = error.message; });
