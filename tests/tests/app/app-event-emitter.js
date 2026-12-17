// the app is node's EventEmitter: this in a listener, the order of on and once, an error nobody hears
// INSPECT

const { EventEmitter } = require("events");
const express = require("express");

const app = express();

app.on("custom", function (a, b) {
    console.log("on", this === app, arguments.length, a, b);
});
app.once("custom", function () {
    console.log("once", this === app, arguments.length);
});
app.on("custom", function () {
    console.log("on after once", this === app);
});
app.prependListener("custom", function () {
    console.log("prepended", this === app);
});
console.log(app.emit("custom", 1, 2, 3));
console.log(app.emit("custom"));
console.log(app.emit("nobody"));
console.log(app.listenerCount("custom"), app.rawListeners("custom").length, app.eventNames());

const kept = () => console.log("kept");
app.once("removal", kept);
app.removeListener("removal", () => {});
console.log("still there", app.listenerCount("removal"));
app.off("removal", kept);
console.log("gone", app.listenerCount("removal"));

const added = [];
app.on("newListener", (name) => added.push(name));
app.on("later", () => {});
console.log("newListener", added);

try {
    console.log("unheard error", app.emit("error", new Error("nobody listens")));
} catch (err) {
    console.log("thrown", err.message);
}
app.on("error", function (err) {
    console.log("heard", this === app, err.message);
});
console.log(app.emit("error", new Error("heard")));

console.log(app.getMaxListeners() === EventEmitter.defaultMaxListeners);
app.removeAllListeners("custom");
console.log(app.listenerCount("custom"), app.emit("custom"));

const sub = express();
sub.on("mount", function (parent) {
    console.log("mount", this === sub, parent === app);
});
app.use("/sub", sub);
process.exit(0);
