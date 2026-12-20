// Only a script may use `with`, and only JavaScript reads the next line as two comparisons.
with (window) {
  fetch("/api/sloppy");
}
var x = a < b > (c);
