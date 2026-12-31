// An answer of "no", with a reason the website understands (app.js, failSheet).
export class Refusal extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
