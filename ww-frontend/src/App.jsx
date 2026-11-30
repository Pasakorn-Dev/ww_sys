// src/App.jsx
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import Login from './pages/Login';
import Layout from './components/Layout'; // นำเข้า Layout ที่เราเพิ่งสร้าง
import Dashboard from './pages/Dashboard';
import Branches from './pages/Branches';
// import Products from './pages/Products'; // นำเข้าหน้า Products
import SyncMaster from './pages/SyncMaster'; // 1. นำเข้าไฟล์ใหม่
import WoodPriceManager from './pages/WoodPriceManager'; // 1. นำเข้าไฟล์ใหม่
import SyncSawWood from './pages/SyncSawWood';
import CheckSawWood from './pages/CheckSawWood';
import ProductionConverReport from './pages/ProductionCoverReport';
import WoodTypeReport from './pages/WoodTypeReport';
import AveragePriceReport from './pages/AveragePriceReport';
import ProductionThickMilReport from './pages/ProductionThickMilReport';
import SawerPerformanceReport from './pages/SawerPerformanceReport';
import RecalculatePrice from './pages/RecalculatePrice';
import DailyProductionReport from './pages/DailyProductionReport';
import SawerPerformanceByLengthReport from './pages/SawerPerformanceByLengthReport';
import SyncWetWood from './pages/SyncWetWood';
import SyncDryWood from './pages/SyncDryWood';
import WetWoodCoverReport from './pages/WetWoodCoverReport';
import DryWoodCoverReport from './pages/DryWoodCoverReport';
import WetWoodPerformanceReport from './pages/WetWoodPerformanceReport';
import DryWoodPerformanceReport from './pages/DryWoodPerformanceReport';
import WetWoodDataReport from './pages/WetWoodDataReport';
import DryWoodDataReport from './pages/DryWoodDataReport';
import AddUser from './pages/AddUser';
import UserGroups from './pages/UserGroups';



function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<Navigate to="/login" replace />} />
        <Route path="/login" element={<Login />} />
        
        {/* ครอบหน้าเว็บที่มีเมนูซ้ายด้วย Layout */}
        <Route element={<Layout />}>
          <Route path="/dashboard" element={<Dashboard />} />
          <Route path="/branches" element={<Branches />} />
          <Route path="/sync-master" element={<SyncMaster />} />
          <Route path="/wood-prices" element={<WoodPriceManager />} /> 
          <Route path="/sync-saw-woods" element={<SyncSawWood />} />
          <Route path="/check-saw-woods" element={<CheckSawWood />} />
          <Route path="/production-cover" element={<ProductionConverReport />} />
          <Route path="/wood-type-ab" element={<WoodTypeReport />} />
          <Route path="/average-price" element={<AveragePriceReport />} />
          <Route path="/production-thick-mil-report" element={<ProductionThickMilReport />} />
          <Route path="/sawer-performance" element={<SawerPerformanceReport />} />
          <Route path="/recalculate-price" element={<RecalculatePrice />} />
          <Route path="/daily-production" element={<DailyProductionReport />} />
          <Route path="/sawer-performance-length" element={<SawerPerformanceByLengthReport />} />
          <Route path="/sync-wet-woods" element={<SyncWetWood />} />
          <Route path="/sync-dry-woods" element={<SyncDryWood />} />
          <Route path="/wet-wood-cover" element={<WetWoodCoverReport />} />
          <Route path="/dry-wood-cover" element={<DryWoodCoverReport />} />
          <Route path="/wet-wood-perf" element={<WetWoodPerformanceReport />} />
          <Route path="/dry-wood-perf" element={<DryWoodPerformanceReport />} />
          <Route path="/wet-wood-data" element={<WetWoodDataReport />} />
          <Route path="/dry-wood-data" element={<DryWoodDataReport />} />
          <Route path="/manage/users" element={<AddUser />} />
          <Route path="/manage/user-groups" element={<UserGroups />} />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}

export default App;