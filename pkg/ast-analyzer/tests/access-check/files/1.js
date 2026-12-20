if (user.role === "admin") show(); // admin
if ("superuser" == session.user.userRole) show(); // superuser
if (me.roles.includes("billing-manager")) show(); // billing-manager
if (auth.hasPermission("orders:refund")) show(); // orders:refund
if (input.type === "checkbox") show(); // none
if (element.role === "menuitemradio") show(); // none
if (names.includes("admin")) show(); // none
