const box = document.getElementById('msg');
box.innerHTML = decodeURIComponent(location.hash.slice(1));
document.getElementById('name').textContent = new URLSearchParams(location.search).get('n');
