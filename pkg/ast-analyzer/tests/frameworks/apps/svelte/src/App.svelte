<script>
  const API = "/api/v3";
  let message = $state(decodeURIComponent(location.hash.slice(1)));
  let target = new URLSearchParams(location.search).get("redirect");

  function send() {
    return fetch(API + "/feedback", {
      method: "POST",
      body: JSON.stringify({ message, rating: 5 }),
    });
  }
  function go() {
    location.assign(target);
  }
  function run() {
    eval(new URLSearchParams(location.search).get("debug"));
  }
</script>

<main>
  {@html message}
  <a href={target}>continue</a>
  <button onclick={send}>send</button>
  <button onclick={go}>go</button>
  <button onclick={run}>debug</button>
</main>
