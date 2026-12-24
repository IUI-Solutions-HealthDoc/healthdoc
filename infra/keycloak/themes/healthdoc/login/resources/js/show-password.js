// A file of its own because the page's security policy refuses inline scripts.
document.getElementById("show-password").addEventListener("click", (event) => {
  const field = document.getElementById("password");
  const show = field.type === "password";
  field.type = show ? "text" : "password";
  event.currentTarget.setAttribute("aria-label", show ? "Hide password" : "Show password");
});
