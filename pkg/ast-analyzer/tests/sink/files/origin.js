location.href = "/users/" + x; // /users/
location.href = "/" + x; // -
location.href = "//" + x; // -
location.href = "#" + x; // #
location.href = "?q=" + x; // ?q=
location.href = `./${x}`; // ./
location.href = `https://api.example.com/${x}`; // https://api.example.com/
location.href = `https://api.example.com${x}`; // -
location.href = "https://user@" + x; // -
location.href = "#".concat(x); // #
location.href = "/a" + "/b" + x; // /a
location.href = x + "/users/"; // -
location.assign("javascript:" + x); // -
el.innerHTML = "/users/" + x; // -
a.href = "/users/" + x; // /users/
import("/chunks/" + location.hash.slice(1)); // /chunks/
