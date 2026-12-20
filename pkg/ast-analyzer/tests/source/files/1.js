a(location.hash); // url
a(location.search); // url
a(document.location.href); // url
a(window.location); // url
a(location); // url
a(document.URL); // url
a(document.referrer); // referrer
a(document.cookie); // cookie
a(window.name); // window-name
a(history.state); // history
a(window.opener); // opener
a(localStorage.getItem("k")); // storage
a(sessionStorage.token); // storage
a(new URLSearchParams(location.search).get("next")); // url-param,url
a(new URL(location.href).searchParams.get("redirect")); // route,url
a(this.$route.query.next); // route
a(router.query.returnTo); // route
const [sp] = useSearchParams(); // route
const { id } = useParams(); // route
a(this.props.location.search); // url
a(new BroadcastChannel("c")); // message
a(e.clipboardData.getData("text")); // clipboard
location.href = "/x"; // none
a(location.origin); // none
u.searchParams.set("a", 1); // none
