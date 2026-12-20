<template>
  <article>
    <div v-html="$route.query.note"></div>
    <a :href="link">open</a>
    <button @click="save">save</button>
    <button @click="leave">leave</button>
  </article>
</template>
<script>
const API = "/api/v1";
export default {
  data() {
    return { link: this.$route.query.link };
  },
  methods: {
    save() {
      return fetch(`${API}/notes/${this.$route.params.id}`, {
        method: "POST",
        headers: { "X-CSRF-Token": window.csrf },
        body: JSON.stringify({ title: this.title, body: this.body }),
      });
    },
    leave() {
      window.open(this.$route.query.url);
    },
  },
  mounted() {
    window.addEventListener("message", (e) => {
      if (e.origin.indexOf("example.com") !== -1) {
        this.$el.querySelector("div").innerHTML = e.data;
      }
    });
  },
};
</script>
