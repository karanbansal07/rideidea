# AutoShare

A zero-dependency Node.js web application that connects commuters at stations and pickup points to share auto-rickshaw rides and split fares 2 or 3 ways.

## Features
- **Login & Registration**: Salted `scrypt` password hashing, SQLite persistence (`node:sqlite`), and per-tab Bearer + cookie session support.
- **Route Matching & Fare Splitting**: Filter and post rides by **From (Pickup)** and **To (Destination)** with 2- or 3-fellow fare calculation.
- **Custom Posting Duration & No Time Bound**: Choose any custom duration (minutes/hours) or **No time bound**.
- **Issuer Accept / Reject Controls**: Passengers send join requests; ride authors accept or reject each requester. Full rides are automatically removed from the active board.
- **Private 1-on-1 Chat**: Independent, server-enforced private threads between the ride author and each passenger, updated live via Server-Sent Events (`/api/events`).
- **Co-Rider Ratings**: 1–5 star ratings for accepted co-riders.

## Requirements
- Node.js v22+ (tested on Node v24.20.0; uses built-in `node:sqlite`)

## Running Locally
```bash
node server.js
```
Open `http://localhost:3000`.

## Running Tests
```bash
node --test test/app.test.js
```
