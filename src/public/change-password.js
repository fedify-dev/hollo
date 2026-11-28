"use strict";

(function () {
  const input = document.getElementById("current-password");
  if (input?.getAttribute("aria-invalid") !== "true") return;

  const descriptionId = input.getAttribute("aria-describedby");
  const error = descriptionId && document.getElementById(descriptionId);
  input.addEventListener("input", () => {
    input.classList.remove("border-red-500", "dark:border-red-500");
    input.classList.add("border-neutral-300", "dark:border-neutral-700");
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
    if (error) error.hidden = true;
  }, { once: true });
})();
