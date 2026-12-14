const form = document.getElementById('rsvp');
const status = document.getElementById('status');
form.addEventListener('submit', async event => {
  event.preventDefault();
  const data = new FormData(form);
  try {
    const response = await fetch('/api/rsvp', {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name: data.get('name'), attending: data.get('attending') === 'yes'})});
    if (!response.ok) throw new Error('Unable to save your RSVP. Please try again.');
    const result = await response.json();
    if (!result.success) throw new Error(result.message);
    status.textContent = 'Your RSVP is saved. Thank you!';
    form.reset();
  } catch (error) { status.textContent = error.message; }
});
