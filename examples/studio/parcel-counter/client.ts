const statusLine = document.querySelector('#status')!;
const button = document.querySelector<HTMLButtonElement>('#reserve')!;
button.addEventListener('click', async function reserve() {
  button.disabled = true;
  try {
    await Promise.resolve();
    const response = await fetch('/api/parcels', { method: 'POST' });
    if (!response.ok) throw new Error('Reservation unavailable');
    const parcel: { id: number } = await response.json();
    statusLine.textContent = 'Parcel ' + String(parcel.id).padStart(3, '0') + ' reserved';
  } catch {
    statusLine.textContent = 'Reservation unavailable';
  } finally {
    button.disabled = false;
  }
});
