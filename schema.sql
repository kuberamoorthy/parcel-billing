CREATE TABLE IF NOT EXISTS branches (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(10) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  is_hub TINYINT(1) NOT NULL DEFAULT 0,
  hub_branch_id INT NULL,
  booking_commission_pct DECIMAL(5,2) NOT NULL DEFAULT 0,
  delivery_commission_pct DECIMAL(5,2) NOT NULL DEFAULT 0,
  next_lr INT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(50) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  full_name VARCHAR(100) NOT NULL,
  branch_id INT NULL,
  role ENUM('admin','hub','manager','staff') NOT NULL DEFAULT 'manager',
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  last_login_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (branch_id) REFERENCES branches(id)
);

CREATE TABLE IF NOT EXISTS parcels (
  id INT AUTO_INCREMENT PRIMARY KEY,
  lr_no VARCHAR(30) NOT NULL UNIQUE,
  booking_date DATETIME NOT NULL,
  from_branch_id INT NOT NULL,
  to_branch_id INT NOT NULL,
  sender_name VARCHAR(100), sender_mobile VARCHAR(20), sender_gstin VARCHAR(20),
  receiver_name VARCHAR(100), receiver_mobile VARCHAR(20), receiver_gstin VARCHAR(20),
  payment_type ENUM('PAID','TO_PAY','CREDIT','FREE') NOT NULL,
  delivery_mode ENUM('GODOWN','DOOR') NOT NULL DEFAULT 'GODOWN',
  status ENUM('BOOKED','IN_TRANSIT','RECEIVED','HUB_TRANSFER','DELIVERED','CANCELLED') NOT NULL DEFAULT 'BOOKED',
  reference_no VARCHAR(50), eway_bill VARCHAR(30), invoice_no VARCHAR(50),
  invoice_amount DECIMAL(12,2) NOT NULL DEFAULT 0, invoice_details VARCHAR(255) NULL,
  freight DECIMAL(10,2) NOT NULL DEFAULT 0,
  loading DECIMAL(10,2) NOT NULL DEFAULT 0,
  unloading DECIMAL(10,2) NOT NULL DEFAULT 0,
  handling DECIMAL(10,2) NOT NULL DEFAULT 0,
  oda DECIMAL(10,2) NOT NULL DEFAULT 0,
  document DECIMAL(10,2) NOT NULL DEFAULT 0,
  risk DECIMAL(10,2) NOT NULL DEFAULT 0,
  door_pickup DECIMAL(10,2) NOT NULL DEFAULT 0,
  door_delivery DECIMAL(10,2) NOT NULL DEFAULT 0,
  sub_total DECIMAL(10,2) NOT NULL DEFAULT 0,
  gst DECIMAL(10,2) NOT NULL DEFAULT 0,
  round_off DECIMAL(10,2) NOT NULL DEFAULT 0,
  net_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
  remarks VARCHAR(255),
  created_by INT NOT NULL,
  delivered_at DATETIME NULL,
  delivered_by INT NULL,
  trip_id INT NULL,
  transferred_to_hub TINYINT(1) NOT NULL DEFAULT 0,
  hub_transfer_reason VARCHAR(255) NULL,
  transferred_at DATETIME NULL,
  transferred_by INT NULL,
  unloading_at_delivery TINYINT(1) NOT NULL DEFAULT 0,
  demurrage DECIMAL(10,2) NOT NULL DEFAULT 0,
  cancelled_at DATETIME NULL,
  cancelled_by INT NULL,
  cancel_reason VARCHAR(255) NULL,
  INDEX idx_from (from_branch_id, status),
  INDEX idx_to (to_branch_id, status),
  INDEX idx_date (booking_date),
  INDEX idx_trip (trip_id),
  FOREIGN KEY (from_branch_id) REFERENCES branches(id),
  FOREIGN KEY (to_branch_id) REFERENCES branches(id),
  FOREIGN KEY (created_by) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS parcel_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  parcel_id INT NOT NULL,
  price_based ENUM('Quantity','Weight') NOT NULL DEFAULT 'Quantity',
  article VARCHAR(100),
  description VARCHAR(255),
  item_value DECIMAL(10,2) NOT NULL DEFAULT 0,
  weight DECIMAL(10,2) NOT NULL DEFAULT 0,
  qty INT NOT NULL DEFAULT 1,
  unit_price DECIMAL(10,2) NOT NULL DEFAULT 0,
  freight_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
  FOREIGN KEY (parcel_id) REFERENCES parcels(id) ON DELETE CASCADE
);

-- Every money movement of a branch. Positive = branch owes head office more, negative = less (earned/credited).
CREATE TABLE IF NOT EXISTS ledger_entries (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL,
  user_id INT NULL,
  entry_date DATETIME NOT NULL,
  category ENUM(
    'BOOKING_PAID',
    'BOOKING_PAID_CANCEL',
    'BOOKING_PAID_UNLOADING_OUT',
    'BOOKING_PAID_UNLOADING_CANCEL',
    'BOOKING_COMMISSION',
    'BOOKING_COMMISSION_CANCEL',
    'BOOKING_LOADING',
    'BOOKING_LOADING_CANCEL',
    'BOOKING_PICKUP',
    'BOOKING_PICKUP_CANCEL',
    'DELIVERY_TOPAY',
    'DELIVERY_TOPAY_CANCEL',
    'DELIVERY_PAID_UNLOADING_IN',
    'DELIVERY_PAID_UNLOADING_CANCEL',
    'DELIVERY_COMMISSION',
    'DELIVERY_COMMISSION_CANCEL',
    'DELIVERY_UNLOADING',
    'DELIVERY_UNLOADING_CANCEL',
    'DELIVERY_DEMURRAGE',
    'DELIVERY_ODA',
    'DELIVERY_ODA_CANCEL',
    'DELIVERY_CHARGE',
    'DELIVERY_CHARGE_CANCEL',
    'HEAD_OFFICE',
    'EXPENSE',
    'TDS'
  ) NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  parcel_id INT NULL,
  note VARCHAR(255),
  INDEX idx_ledger (branch_id, entry_date),
  FOREIGN KEY (branch_id) REFERENCES branches(id)
);

-- Charges allocated to the company / head office account (e.g. document, freight, handling, risk, GST).
CREATE TABLE IF NOT EXISTS company_ledger (
  id INT AUTO_INCREMENT PRIMARY KEY,
  entry_date DATETIME NOT NULL,
  category ENUM('DOCUMENT','FREIGHT','HANDLING','RISK','GST','ROUND_OFF') NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  parcel_id INT NOT NULL,
  from_branch_id INT NOT NULL,
  to_branch_id INT NOT NULL,
  note VARCHAR(255),
  INDEX idx_company_ledger (entry_date, category),
  FOREIGN KEY (parcel_id) REFERENCES parcels(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS trips (
  id INT AUTO_INCREMENT PRIMARY KEY,
  trip_no VARCHAR(30) NOT NULL UNIQUE,
  vehicle_no VARCHAR(20) NOT NULL,
  driver_name VARCHAR(100), driver_mobile VARCHAR(20),
  from_branch_id INT NOT NULL,
  to_branch_id INT NOT NULL,
  status ENUM('DISPATCHED','ARRIVED') NOT NULL DEFAULT 'DISPATCHED',
  created_by INT NOT NULL,
  dispatched_at DATETIME NOT NULL,
  arrived_at DATETIME NULL,
  INDEX idx_trip_from (from_branch_id, status),
  INDEX idx_trip_to (to_branch_id, status),
  FOREIGN KEY (from_branch_id) REFERENCES branches(id),
  FOREIGN KEY (to_branch_id) REFERENCES branches(id)
);

CREATE TABLE IF NOT EXISTS vehicles (
  id INT AUTO_INCREMENT PRIMARY KEY,
  vehicle_no VARCHAR(25) NOT NULL UNIQUE,
  vehicle_type VARCHAR(50) DEFAULT 'Cargo Van',
  driver_name VARCHAR(100),
  driver_mobile VARCHAR(20),
  branch_id INT NULL,
  notes VARCHAR(255),
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (branch_id) REFERENCES branches(id)
);

CREATE TABLE IF NOT EXISTS contacts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  mobile VARCHAR(20),
  gstin VARCHAR(20),
  contact_type ENUM('SENDER','RECEIVER','BOTH') NOT NULL DEFAULT 'BOTH',
  city VARCHAR(80),
  address VARCHAR(255),
  branch_id INT NULL,
  notes VARCHAR(255),
  created_by INT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (branch_id) REFERENCES branches(id)
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  user_id INT NULL,
  branch_id INT NULL,
  action VARCHAR(50) NOT NULL,
  entity_type VARCHAR(30) NULL,
  entity_id INT NULL,
  details VARCHAR(255),
  ip_address VARCHAR(64),
  INDEX idx_activity_time (created_at),
  INDEX idx_activity_user (user_id, created_at),
  INDEX idx_activity_branch (branch_id, created_at)
);

CREATE TABLE IF NOT EXISTS settings (
  skey VARCHAR(64) PRIMARY KEY,
  svalue TEXT NULL,
  updated_by INT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS head_office_payments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL,
  submitted_by INT NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  upi_txn_id VARCHAR(100) NOT NULL,
  note VARCHAR(255) NULL,
  screenshot_mime VARCHAR(64) NOT NULL,
  screenshot_data MEDIUMBLOB NOT NULL,
  screenshot_name VARCHAR(150) NULL,
  status ENUM('PENDING','VERIFIED','REJECTED') NOT NULL DEFAULT 'PENDING',
  submitted_at DATETIME NOT NULL,
  verified_by INT NULL,
  verified_at DATETIME NULL,
  verify_note VARCHAR(255) NULL,
  ledger_entry_id INT NULL,
  INDEX idx_ho_pay_branch (branch_id, status, submitted_at),
  INDEX idx_ho_pay_status (status, submitted_at),
  FOREIGN KEY (branch_id) REFERENCES branches(id),
  FOREIGN KEY (submitted_by) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS companies (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_name VARCHAR(120) NOT NULL,
  gstin VARCHAR(25) NULL,
  contact_person VARCHAR(100) NULL,
  phone VARCHAR(25) NULL,
  email VARCHAR(120) NULL,
  address VARCHAR(255) NULL,
  branch_id INT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_company_branch (branch_id, is_active),
  FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS hub_commission_payments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL,
  bill_month CHAR(7) NOT NULL,
  bills_count INT NOT NULL DEFAULT 0,
  rate_per_bill DECIMAL(10,2) NOT NULL DEFAULT 7.00,
  amount DECIMAL(12,2) NOT NULL,
  payment_mode ENUM('UPI','DIRECT') NOT NULL DEFAULT 'UPI',
  upi_txn_id VARCHAR(100) NOT NULL,
  note VARCHAR(255) NULL,
  screenshot_mime VARCHAR(64) NULL,
  screenshot_data MEDIUMBLOB NULL,
  screenshot_name VARCHAR(150) NULL,
  status ENUM('PENDING','VERIFIED','REJECTED') NOT NULL DEFAULT 'PENDING',
  submitted_by INT NOT NULL,
  submitted_at DATETIME NOT NULL,
  verified_by INT NULL,
  verified_at DATETIME NULL,
  verify_note VARCHAR(255) NULL,
  INDEX idx_comm_branch_month (branch_id, bill_month, status),
  INDEX idx_comm_status (status, submitted_at),
  FOREIGN KEY (branch_id) REFERENCES branches(id),
  FOREIGN KEY (submitted_by) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS parcel_attachments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  parcel_id INT NOT NULL,
  file_name VARCHAR(150) NOT NULL,
  mime VARCHAR(80) NOT NULL,
  size_bytes INT NOT NULL,
  data MEDIUMBLOB NOT NULL,
  uploaded_by INT NULL,
  uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_att_parcel (parcel_id),
  FOREIGN KEY (parcel_id) REFERENCES parcels(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS parcel_notes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  parcel_id INT NOT NULL,
  user_id INT NULL,
  note_text VARCHAR(255) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_parcel_note (parcel_id, created_at),
  FOREIGN KEY (parcel_id) REFERENCES parcels(id) ON DELETE CASCADE
);
