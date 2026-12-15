# Parcel Billing Software — Project Overview

Multi-branch parcel booking, trip dispatch, delivery tracking, ledger accounting, **Pondicherry Main HUB** control, registered **Companies**, and **₹ 7/bill Commission** management built with **Node.js + Express + EJS + MySQL** (local & Vercel).

---

## Simple System Flow Chart

```mermaid
flowchart LR
  Login["1. Manual Login (/login)"]
  Branch["Branch (Kumbakonam)"]
  Hub["Pondicherry Main HUB (/hub)"]
  Admin["System Admin (/admin)"]

  Booking["Booking -> Half-A4 Bill"]
  Trip["Trips Overview (Load Vehicle)"]
  Delivery["Delivery / HUB Transfer"]
  PayHub["Accounts -> Pay to Hub"]
  PayHo["Accounts -> Pay to Head Office (Consolidated)"]

  Login --> Branch
  Login --> Hub
  Login --> Admin

  Branch --> Booking --> Trip --> Delivery --> PayHub --> Hub
  Hub --> Delivery --> PayHo --> Admin
```

---

## Login Usernames & Passwords (`setup.js`)

Enter credentials manually on `/login` (automatic username/password fill is disabled). Change default passwords in `/admin` for live use.

| Role / Branch                   | Username      | Password     | Access Level                                                                            |
| ------------------------------- | ------------- | ------------ | --------------------------------------------------------------------------------------- |
| **Kumbakonam (Branch)**         | `kumbakonam`  | `Kmb@2026`   | Bookings, Trips, Deliveries, Ledger, Accounts -> Pay to Hub                             |
| **Pondicherry (Main HUB)**      | `pondicherry` | `Pdy@2026`   | HUB Control (`/hub`), Consolidated Hub + Branches billing to Admin, Verifies Pay to Hub |
| **System Admin (Full Control)** | `admin`       | `Admin@2026` | Complete System Control, Admin Payment QR Setup, Verifies Consolidated Hub Payments     |

Add extra branch staff via Admin Panel (`/admin`) or CLI:

```powershell
node adduser.js ravi Ravi@123 "Ravi Kumar" KMB
```

---

## Project Overview & Models

| Area                      | How It Works                                                                                                                                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Bookings & Bill**       | List opens first (`/booking`); **New Booking** opens calculator (`Weight`/`Qty`, `Door`/`Godown` delivery, live GST & Risk) and prints a half-A4 Consignment Note (`bill.ejs`, no company branding).                                        |
| **Trips Overview**        | Shown directly under main Dashboard **Overview** (`dashboard.ejs` & `header.ejs`); loads `BOOKED` parcels onto a vehicle (`IN_TRANSIT`) and marks all `RECEIVED` upon arrival.                                                              |
| **Delivery & HUB**        | Destination collects `TO_PAY`; undeliverable parcels escalate via `HUB_TRANSFER` to Pondicherry Main HUB (`/hub`).                                                                                                                          |
| **Ledger Model**          | `From` gets Door Pickup & Loading credits (`-`); `Dest` gets Unloading, ODA & Door Delivery credits (`-`); Company gets Document, Freight, Handling, Risk & GST. `PAID` debits booking branch (`+`); `TO_PAY` debits delivery branch (`+`). |
| **₹ 7/Bill Consolidated** | `Branches + Hub → Consolidated Billing → Hub → Admin`. Branches have `₹ 0` direct Admin obligation; Hubs pay combined bills × `₹ 7` via Admin's QR in Accounts -> **Pay to Head Office** or `/hub`.                                         |
| **Accounts Settlements**  | Payment links live under **Operations & Accounts** (`Pay to Hub` for Branch → HUB ledger settlements; `Pay to Head Office` for Hub → Admin payments), keeping the Dashboard clean and operational.                                          |
| **Companies & Control**   | Registered Companies directory, Admin Receiving Payment QR configuration (UPI + optional uploaded QR image, Admin-only), and user/branch logs.                                                                                              |

---

## Flat Folder Structure

All code sits in one flat directory (`parcel-billing/` with no nested source folders):

- **Server & Logic**: `index.js` (Vercel entry), `server.js` (app, auth, bookings, trips, ledger, reports), `routes_manage.js` (HUB, Admin, companies, UPI/commission, masters), `helpers.js` (calculations, ledger, RBAC, UPI QR), `db.js` (MySQL + `DB_SSL`)
- **Database & Setup**: `schema.sql` (14 MySQL tables), `setup.js` (schema migration + starter users), `adduser.js`
- **Views & Styles**: `header.ejs`, `footer.ejs`, `login.ejs`, `dashboard.ejs`, `booking.ejs`, `parcels.ejs`, `bill.ejs`, `trips.ejs`, `trip_new.ejs`, `trip.ejs`, `ledger.ejs`, `reports.ejs`, `hub.ejs`, `admin.ejs`, `pay_ho.ejs`, `pay_to_hub.ejs`, `pay_box.ejs`, `pay_verify.ejs`, `commission_pay_box.ejs`, `settings_box.ejs`, `vehicles.ejs`, `contacts.ejs`, `error.ejs`, `soon.ejs`, `booking.js`, `style.css`

---

## Quick Start

```powershell
npm install
copy .env.example .env
# Edit .env with MySQL details (supports DB_SSL=true for DigitalOcean / MYSQL_PUBLIC_URL for Railway)
npm run setup
npm start
```

Open `http://localhost:3000` (local) or deploy using `vercel.json` on Vercel.

---

## Latest changes (Delivery, Hub and Admin updates)

- **Admin page:** "Register New Company" form removed. "Pay to Hub" is not shown to Admin. Hub menu says **Pay to Admin** (was "Pay to Head Office").
- **Pay to Hub:** only branches see it. The Pondicherry hub sees **Verify Branch Payments** (checks the UPI payment a branch submitted and closes the amount).
- **Delivery is now separate pages:** Receive Parcels, Deliver Parcels, Today's Delivery, Transferred to HUB, and Verify Deliveries (hub only).
- **Receive:** vehicle number, date and time, and the "material checked" tick box are all required before a parcel can be received.
- **Deliver:** customer phone number and delivery date are required. The delivery then waits for the hub. When the hub clicks **Verify**, the parcel shows **Full Delivery**. Deliveries done by the hub itself are verified automatically.
- **Pondicherry hub default view:** the hub sees only Pondicherry data. Choosing a branch from the Branch drop-down shows only that branch (parcel lists and trips). Admin can still see all branches.
- **Search button** with a clear Search box on Bookings, Receive, Deliver, Today's Delivery and All Parcels. If only one bill matches, its bill opens directly.
- **Commission:** booking commission and delivery commission are calculated on freight only. Each bill page shows an article-wise table with the booking branch share, the delivery branch share and the company share.
- Removed the "Consolidated Billing Notice" and similar formula notes from branch pages.

New database columns are added automatically when the app starts, so no manual SQL is needed.
Do not put your real `.env` into GitHub or into a ZIP you share.

---

## Charges, Excel, dates, attachments (latest)

- **Charge Settings** (Accounts and Operators menu, Main Hub only): ON/OFF and rates for loading, unloading, handling, document, risk, ODA, door pickup and door delivery. Branches cannot open this page.
- **Automatic charges** on every new booking, calculated on freight (quantity × unit price): loading 7%, unloading 5%, handling OFF (set a rate and switch ON when needed), document fixed ₹50, risk 0.05% of item value. A charge that is OFF is never added. Typed amounts for these charges are ignored. The booking page shows them live.
- **Download Excel** button on Bookings, Deliveries, All Parcels, Trips, Ledger, Monthly Report, Contacts and Vehicles. The file has the same filters as the page.
- **Date filter** (From date, To date, Today, All dates). Lists open with today's records only. Old records show only when you pick dates or All dates. Searching for a bill number looks through all dates. Pending lists (To Be Loaded, Loaded But Not Received, To Be Received, To Be Delivered, Transferred to HUB) show every pending parcel of any date so nothing is hidden.
- **Booking attachments:** up to 3 photos or PDFs with a booking, and more can be added later from the bill page. Photos are shrunk in the browser. Files are stored in the database (table `parcel_attachments`).
- **Dashboard** redesigned: amount to collect, payable amount with payment QR, My Booking, My Delivery, Upcoming Trips (click opens the Trips list).
- **Trips** list redesigned: search, route, status and date filters.

Install the new package once: `npm install` (adds `exceljs`).
