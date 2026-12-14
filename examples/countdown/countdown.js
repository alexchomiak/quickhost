const target = new Date(new Date().getFullYear() + 1, 0, 1);
document.getElementById('year').textContent = String(target.getFullYear());
document.getElementById('target').textContent = target.toLocaleDateString(undefined, {dateStyle: 'full'});

function update() {
  let remaining = Math.max(0, Math.floor((target.getTime() - Date.now()) / 1000));
  for (const [id, unit] of [['days', 86400], ['hours', 3600], ['minutes', 60], ['seconds', 1]]) {
    document.getElementById(id).textContent = String(Math.floor(remaining / unit)).padStart(2, '0');
    remaining %= unit;
  }
}
update();
setInterval(update, 1000);
