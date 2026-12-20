import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  createBrowserRouter,
  RouterProvider,
  useSearchParams,
  useNavigate,
  useParams,
} from "react-router-dom";
import axios from "axios";

const api = axios.create({ baseURL: "/api/v2", headers: { "X-Client": "web" } });
const BASE = "/internal/v1";

function request(path, options) {
  return fetch(BASE + path, options);
}

function Preview() {
  const [params] = useSearchParams();
  const html = params.get("preview");
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
}

function Users() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [user, setUser] = useState(null);
  useEffect(() => {
    api.get(`/users/${id}`).then((r) => setUser(r.data));
  }, [id]);
  const remove = () =>
    api
      .delete(`/users/${id}`)
      .then(() => navigate(new URLSearchParams(window.location.search).get("next")));
  const promote = () =>
    request(`/users/${id}/role`, { method: "PUT", body: JSON.stringify({ role: "admin" }) });
  return (
    <p>
      <a href={user?.website} onClick={remove}>
        {user?.name}
      </a>
      <button onClick={promote}>promote</button>
    </p>
  );
}

function Bridge() {
  useEffect(() => {
    const onMessage = (event) => {
      document.getElementById("out").innerHTML = event.data.html;
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  return <div id="out" />;
}

function Login() {
  const go = () => {
    window.location.href = new URLSearchParams(window.location.search).get("returnTo");
  };
  return <button onClick={go}>sign in</button>;
}

const router = createBrowserRouter([
  { path: "/", element: <Login /> },
  { path: "/preview", element: <Preview /> },
  { path: "/admin/users/:id", element: <Users /> },
  { path: "/bridge", element: <Bridge /> },
]);

createRoot(document.getElementById("root")).render(<RouterProvider router={router} />);
