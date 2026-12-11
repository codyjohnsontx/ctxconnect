/**
 * The script the root layout runs in `<head>`, before first paint, so a dark
 * browser never flashes light.
 *
 * Nothing stored is light: the product starts light by decision, and the
 * system's preference is not consulted - the control at the top of the login
 * page, and Appearance on Settings, are the only ways to dark. A browser that
 * refuses storage starts light too. The key is a retained identifier
 * (tests/product-name.test.ts).
 */
export const themeBootScript = `try{document.documentElement.classList.toggle("dark",localStorage.getItem("ctx-theme")==="dark")}catch{}`;
