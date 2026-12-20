<script>
  export let html;
  const load = () => fetch(`/api/cards/${html}`);
  document.getElementById("x").innerHTML = location.hash;
</script>

<div class="card">
  {@html html}
  <p>{html}</p>
</div>
