const express = require("express");
const app = express();
const port = process.env.PORT || 3000;

app.get("/", (req, res) => {
    res.sendFile("index.html", { root: __dirname });
});

app.get("/style.css", (req, res) => {
    res.sendFile("style.css", { root: __dirname });
});

app.listen(port, () => {
    console.log(`Server is running on port ${port}`);
});