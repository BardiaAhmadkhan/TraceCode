const canvas = document.querySelector('#orbit-chart');
const context = canvas.getContext('2d');
const reading = document.querySelector('#reading');
const turn = Math.PI * 2;
let angle = 0;

function draw() {
  if (!context) return;
  const c = context;
  c.setTransform(canvas.width / 540, 0, 0, canvas.height / 245, 0, 0);
  c.clearRect(0, 0, 540, 245);
  c.save();
  c.translate(270, 122);
  c.lineWidth = 0.75;

  // The reference axes and graduated outer ring share the probe's clockwise bearing.
  c.strokeStyle = '#435260';
  c.setLineDash([2, 5]);
  c.beginPath();
  c.moveTo(-223, 0);
  c.lineTo(223, 0);
  c.moveTo(0, -111);
  c.lineTo(0, 111);
  c.stroke();
  c.setLineDash([]);
  for (const r of [42, 79, 106]) {
    c.strokeStyle = r === 79 ? '#91b2b2' : '#536b78';
    c.beginPath();
    c.ellipse(0, 0, r * 1.8, r, 0, 0, turn);
    c.stroke();
  }
  c.strokeStyle = '#6e838b';
  c.beginPath();
  for (let i = 0; i < 72; i++) {
    const a = (i * turn) / 72,
      tick = i % 6 === 0 ? 5 : 2;
    c.moveTo(Math.cos(a) * 192, Math.sin(a) * 107);
    c.lineTo(Math.cos(a) * (192 + tick), Math.sin(a) * (107 + tick));
  }
  c.stroke();
  c.fillStyle = '#abc1c8';
  c.font = '10px monospace';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText('180°', -220, -9);
  c.fillText('0°', 216, -9);
  const a = angle;
  c.strokeStyle = '#9bcdbf';
  c.lineWidth = 1.9;
  c.beginPath();
  c.ellipse(0, 0, 142.2, 79, 0, a - turn / 12, a);
  c.stroke();
  c.fillStyle = '#a4c9bf';
  for (let i = 0; i < 12; i++) {
    const b = (i * turn) / 12;
    c.beginPath();
    c.arc(Math.cos(b) * 142.2, Math.sin(b) * 79, 1.65, 0, turn);
    c.fill();
  }
  const sun = c.createRadialGradient(-4, -5, 1, 2, 2, 15);
  sun.addColorStop(0, '#fff4c8');
  sun.addColorStop(0.62, '#ecdba0');
  sun.addColorStop(1, '#ae8854');
  c.fillStyle = sun;
  c.beginPath();
  c.arc(0, 0, 12, 0, turn);
  c.fill();
  c.strokeStyle = '#746d57';
  c.lineWidth = 0.75;
  c.beginPath();
  c.arc(0, 0, 17, 0, turn);
  c.stroke();
  const x = Math.cos(a) * 142,
    y = Math.sin(a) * 79;
  c.fillStyle = '#172936';
  c.strokeStyle = '#bddad0';
  c.lineWidth = 1.3;
  c.beginPath();
  c.arc(x, y, 7, 0, turn);
  c.fill();
  c.stroke();
  c.fillStyle = '#9ed0bb';
  c.beginPath();
  c.arc(x, y, 3.25, 0, turn);
  c.fill();
  c.restore();
}

function advanceOrbit() {
  angle = (angle + Math.PI / 6) % turn;
  reading.textContent = 'Bearing ' + (Math.round((angle * 180) / Math.PI) % 360) + '°';
  draw();
}
document.querySelector('#advance').addEventListener('click', advanceOrbit);
draw();
