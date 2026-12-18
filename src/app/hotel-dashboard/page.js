'use client';
import { useState, useEffect, useRef } from 'react';
import { io } from 'socket.io-client';
import { initializeApp } from 'firebase/app';
import { getMessaging, getToken } from 'firebase/messaging';

const DEFAULT_OPERATING_HOURS = {
  Monday: { open: '08:00', close: '22:00', closed: false },
  Tuesday: { open: '08:00', close: '22:00', closed: false },
  Wednesday: { open: '08:00', close: '22:00', closed: false },
  Thursday: { open: '08:00', close: '22:00', closed: false },
  Friday: { open: '08:00', close: '23:00', closed: false },
  Saturday: { open: '08:00', close: '23:00', closed: false },
  Sunday: { open: '08:00', close: '22:00', closed: false }
};

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function normalizeOperatingHours(rawHours) {
  const merged = {};
  Object.keys(DEFAULT_OPERATING_HOURS).forEach((day) => {
    const base = DEFAULT_OPERATING_HOURS[day];
    const incoming = rawHours && typeof rawHours === 'object' ? rawHours[day] : null;
    merged[day] = {
      open: incoming?.open || base.open,
      close: incoming?.close || base.close,
      closed: typeof incoming?.closed === 'boolean' ? incoming.closed : base.closed,
    };
  });
  return merged;
}

export default function HotelDashboardPage() {
  const [hotelName, setHotelName] = useState('Partner Hotel');
  const [restaurantId, setRestaurantId] = useState('');
  const [orders, setOrders] = useState([]);
  const [menuItems, setMenuItems] = useState([]);
  const [hotelStatus, setHotelStatus] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Automatic operatingHours state (synced with backend restaurant/brand operatingHours)
  const [autoScheduleEnabled, setAutoScheduleEnabled] = useState(true);
  const [operatingHours, setOperatingHours] = useState(() => normalizeOperatingHours(null));
  const [scheduleSavedMsg, setScheduleSavedMsg] = useState('');
  const [savingSchedule, setSavingSchedule] = useState(false);

  const todayName = DAY_NAMES[new Date().getDay()];
  const todayHours = operatingHours[todayName] || DEFAULT_OPERATING_HOURS[todayName];
  
  // Navigation & Sound settings state
  const [activeTab, setActiveTab] = useState('orders');
  const [notificationSound, setNotificationSound] = useState('bell');
  const [restaurantProfile, setRestaurantProfile] = useState({});
  const [menuSearchQuery, setMenuSearchQuery] = useState('');

  // Incoming order popup modal state
  const [incomingPopupOrder, setIncomingPopupOrder] = useState(null);

  // Audio looping reference so sound repeats continuously until an order is accepted or rejected
  const audioLoopRef = useRef(null);
  // Prevent 5s polling from overwriting schedule while user is editing or saving
  const scheduleDirtyRef = useRef(false);
  const scheduleLockUntilRef = useRef(0);

  const normalizeKey = (val) => String(val || '').trim().toLowerCase();

  const itemBelongsToThisHotel = (item, order, targetHotel, targetRestId) => {
    const cleanTarget = normalizeKey(targetHotel);
    const itemHotel = item?.hotelName || item?.restaurantName || item?.restaurant || item?.hotel || item?.brand || '';
    const itemHotelId = item?.hotelId || item?.restaurantId || '';

    if (normalizeKey(itemHotel)) {
      const matchesName = normalizeKey(itemHotel) === cleanTarget;
      const matchesId = Boolean(targetRestId && itemHotelId && String(itemHotelId) === String(targetRestId));
      return matchesName || matchesId;
    }

    if (targetRestId && itemHotelId) {
      return String(itemHotelId) === String(targetRestId);
    }

    const orderHotel = order?.restaurant || order?.hotelName || order?.restaurantName || order?.hotel || order?.brand || '';
    const orderHotelId = order?.restaurantId || order?.hotelId || '';
    return (
      normalizeKey(orderHotel) === cleanTarget ||
      Boolean(targetRestId && orderHotelId && String(orderHotelId) === String(targetRestId))
    );
  };

  const getHotelOrderItems = (order, targetHotel = hotelName, targetRestId = restaurantId) => {
    const rawItems = Array.isArray(order?.items) ? order.items : [];
    return rawItems.filter((item) => itemBelongsToThisHotel(item, order, targetHotel, targetRestId));
  };

  // Helper to extract schedule fields matching the backend operatingHours structure
  const extractScheduleFromRecord = (record) => {
    if (!record || typeof record !== 'object') return null;

    const enabled =
      record.autoMode !== undefined
        ? Boolean(record.autoMode)
        : Boolean(record.autoScheduleEnabled ?? record.isAutoSchedule ?? true);

    const rawHours =
      (record.operatingHours && typeof record.operatingHours === 'object' ? record.operatingHours : null) ||
      (record.schedule && typeof record.schedule === 'object' ? record.schedule : null) ||
      (record.timings && typeof record.timings === 'object' ? record.timings : null) ||
      null;

    return {
      enabled,
      operatingHours: normalizeOperatingHours(rawHours),
    };
  };

  // Helper to strictly calculate food-only total price using original menu prices from catalog with fallback name matching
  const calculateFoodOnlyTotal = (order, currentMenu, targetHotel = hotelName, targetRestId = restaurantId) => {
    const hotelItems = getHotelOrderItems(order, targetHotel, targetRestId);
    if (hotelItems.length > 0) {
      return hotelItems.reduce((sum, item) => {
        const foodId = String(item.foodItem || item.id || '');
        const itemName = (item.name || item.englishName || '').trim().toLowerCase();
        
        const catalogItem = currentMenu.find(m => 
          String(m._id) === foodId || (itemName && m.name.trim().toLowerCase() === itemName)
        );
        
        const itemPrice = catalogItem ? catalogItem.price : (item.basePrice || item.price || 0);
        const itemQty = item.quantity || item.qty || 1;
        return sum + (itemPrice * itemQty);
      }, 0);
    }
    return order.foodTotal || order.subtotal || order.totalAmount || order.total || order.totalPrice || 0;
  };

  // Play continuous audio alert loop using Web Audio API with user-interaction unlock handler
  const startAudioLoop = (soundType) => {
    if (audioLoopRef.current) return; // Already playing

    try {
      const playTone = () => {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) return;
        const audioCtx = new AudioContextClass();
        
        if (audioCtx.state === 'suspended') {
          audioCtx.resume();
        }

        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        
        osc.type = soundType === 'siren' ? 'sawtooth' : soundType === 'chime' ? 'sine' : 'triangle';
        osc.frequency.setValueAtTime(soundType === 'siren' ? 880 : 587.33, audioCtx.currentTime);
        
        gain.gain.setValueAtTime(0.3, audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 1.5);
        
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        
        osc.start();
        osc.stop(audioCtx.currentTime + 1.5);
      };

      playTone();
      audioLoopRef.current = setInterval(playTone, 2000);
    } catch (e) {
      console.log('Audio playback prevented or unsupported', e);
    }
  };

  const stopAudioLoop = () => {
    if (audioLoopRef.current) {
      clearInterval(audioLoopRef.current);
      audioLoopRef.current = null;
    }
  };

  const playSingleAlert = (soundType) => {
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return;
      const audioCtx = new AudioContextClass();
      
      if (audioCtx.state === 'suspended') {
        audioCtx.resume();
      }

      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      
      osc.type = soundType === 'siren' ? 'sawtooth' : soundType === 'chime' ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(soundType === 'siren' ? 880 : 587.33, audioCtx.currentTime);
      
      gain.gain.setValueAtTime(0.3, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 1.5);
      
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      
      osc.start();
      osc.stop(audioCtx.currentTime + 1.5);
    } catch (e) {
      console.log('Audio playback prevented or unsupported', e);
    }
  };

  const fetchDashboardData = (targetHotel, isInitial = false) => {
    const API_URL = process.env.NEXT_PUBLIC_API_URL || 'https://food-cgs4.onrender.com';
    const cleanTarget = targetHotel.trim().toLowerCase();

    Promise.all([
      fetch(`${API_URL}/api/orders`).then(res => res.json()).catch(() => []),
      fetch(`${API_URL}/api/foods`).then(res => res.json()).catch(() => []),
      fetch(`${API_URL}/api/foods/restaurants`).then(res => res.json()).catch(() => []),
      fetch(`${API_URL}/api/brands`).then(res => res.json()).catch(() => [])
    ])
      .then(([orderData, foodData, restaurantData, brandData]) => {
        // 1. Extract restaurant and brand catalog items first to build formatted menu
        const restList = Array.isArray(restaurantData) ? restaurantData : (restaurantData.restaurants || restaurantData.data || restaurantData.result || []);
        const bList = Array.isArray(brandData) ? brandData : (brandData.brands || brandData.data || brandData.result || []);

        const currentRest = restList.find(r => {
          const rName = r.hotelName || r.hotel || r.restaurant || r.restaurantName || r.name || r.title || '';
          return rName.trim().toLowerCase() === cleanTarget;
        });

        const currentBrand = bList.find(b => {
          const bName = b.name || b.brandName || b.title || '';
          return bName.trim().toLowerCase() === cleanTarget;
        });

        let targetRestId = '';
        const activeRecord = currentBrand || currentRest;
        if (activeRecord) {
          targetRestId = activeRecord._id || activeRecord.id;
          setRestaurantId(targetRestId);
          const isOpenState = activeRecord.isManuallyOpen !== undefined ? activeRecord.isManuallyOpen : (activeRecord.isOpen !== undefined ? activeRecord.isOpen : true);
          setHotelStatus(isOpenState);
          setRestaurantProfile({ ...activeRecord, isBrandAccount: Boolean(currentBrand) });

          const canSyncSchedule =
            isInitial ||
            (!scheduleDirtyRef.current && Date.now() > scheduleLockUntilRef.current);

          if (canSyncSchedule) {
            const parsedSchedule = extractScheduleFromRecord(activeRecord);
            if (parsedSchedule) {
              setAutoScheduleEnabled(parsedSchedule.enabled);
              setOperatingHours(parsedSchedule.operatingHours);
            }
          }
        }

        const allFoods = Array.isArray(foodData) ? foodData : (foodData.foods || foodData.items || foodData.data || foodData.result || []);
        const embeddedMenu = currentRest?.menu || currentBrand?.menu || currentRest?.items || currentBrand?.items || [];
        
        // STRICT FILTER: Only match food items belonging explicitly to this hotel/brand name or restaurant ID
        const matchedFoods = allFoods.filter(f => {
          const fRest = f.restaurant || f.hotelName || f.hotel || f.hotelname || f.brand || f.restaurantName || '';
          const fHotelId = f.hotelId || f.restaurantId || '';
          const matchesName = fRest.trim().toLowerCase() === cleanTarget;
          const matchesId = targetRestId && (fHotelId === targetRestId);
          return matchesName || matchesId;
        });

        const combinedMenu = [...embeddedMenu, ...matchedFoods];
        
        // Deduplicate menu items by ID or name
        const uniqueMenuMap = new Map();
        combinedMenu.forEach(item => {
          const validId = item._id || item.id || item.englishName || item.name;
          if (validId && !uniqueMenuMap.has(validId)) {
            uniqueMenuMap.set(validId, item);
          }
        });

        const finalMenuList = Array.from(uniqueMenuMap.values());

        const formattedMenu = finalMenuList.map((item, idx) => {
          const exactName = item.englishName || item.itemName || item.dishName || item.foodName || item.title || item.name || item.dish || item.strName || `Dish #${idx + 1}`;
          const exactPrice = item.basePrice !== undefined ? Number(item.basePrice) : Number(item.price || item.cost || item.amount || item.rate || 150);
          
          // Fixed: Properly check both isAvailable and available properties with true default fallback
          const isAvail = item.isAvailable !== false && item.available !== false;

          const validId = item._id || item.id;
          if (!validId) return null;

          return {
            _id: validId,
            name: exactName,
            price: exactPrice,
            isAvailable: isAvail
          };
        }).filter(Boolean);

        setMenuItems(formattedMenu);

        // 2. Filter orders for this specific hotel dashboard and keep only this hotel's ordered items
        const allOrders = Array.isArray(orderData) ? orderData : (orderData.orders || orderData.data || orderData.result || []);
        const filteredOrders = allOrders
          .map(o => {
            const rest = o.restaurant || o.hotelName || o.restaurantName || o.hotel || o.brand || '';
            const restId = o.restaurantId || o.hotelId || '';
            const orderMatchesHotel =
              rest.trim().toLowerCase() === cleanTarget ||
              Boolean(targetRestId && restId && String(restId) === String(targetRestId));
            const hotelItems = getHotelOrderItems(o, targetHotel, targetRestId);

            if (!orderMatchesHotel && hotelItems.length === 0) return null;
            if (Array.isArray(o.items) && o.items.length > 0 && hotelItems.length === 0) return null;

            return {
              ...o,
              items: hotelItems.length > 0 ? hotelItems : o.items
            };
          })
          .filter(Boolean);

        // Check if there are any pending/new incoming orders to trigger alarm loop & popup modal
        const pendingOrders = filteredOrders.filter(o => !o.status || o.status === 'Pending' || o.status === 'Hub');
        if (pendingOrders.length > 0) {
          const savedSound = localStorage.getItem('shopmatries_notification_sound') || 'bell';
          startAudioLoop(savedSound);
          if (!incomingPopupOrder) {
            setIncomingPopupOrder(pendingOrders[0]);
          }
        } else {
          stopAudioLoop();
          setIncomingPopupOrder(null);
        }

        setOrders(filteredOrders);
        if (isInitial) setLoading(false);
      })
      .catch(err => {
        console.error('Failed to load dashboard data:', err);
        if (isInitial) {
          setError('Unable to sync hotel data from backend.');
          setLoading(false);
        }
      });
  };

  useEffect(() => {
    // Ultra-persistent session recovery ensuring correct restaurant/brand name retrieval
    let storedHotel = localStorage.getItem('shopmatries_hotel_name') || sessionStorage.getItem('shopmatries_hotel_name');
    if (!storedHotel || storedHotel === 'undefined' || storedHotel === 'null') {
      storedHotel = 'Partner Hotel';
    }
    localStorage.setItem('shopmatries_hotel_name', storedHotel);
    sessionStorage.setItem('shopmatries_hotel_name', storedHotel);

    const storedSound = localStorage.getItem('shopmatries_notification_sound') || 'bell';
    setHotelName(storedHotel);
    setNotificationSound(storedSound);

    // Initial fetch
    fetchDashboardData(storedHotel, true);

    // Register Firebase Push Notifications specifically scoped for Hotel Dashboard Admin
    async function registerFCMToken() {
      try {
        if (!('Notification' in window)) return;
        const permission = await Notification.requestPermission();
        if (permission === 'granted') {
          const firebaseConfig = {
            apiKey: "AIzaSyDxBOa3ciYVdVmfYwyEIF2Rlg3b5QRcNkw",
            authDomain: "buybrigg-notifications.firebaseapp.com",
            projectId: "buybrigg-notifications",
            storageBucket: "buybrigg-notifications.firebasestorage.app",
            messagingSenderId: "790613462958",
            appId: "1:790613462958:web:0f8f70123c41935cbb823f",
            measurementId: "G-Y1HMZ2JV4C"
          };

          const app = initializeApp(firebaseConfig);
          const messaging = getMessaging(app);

          let swRegistration = null;
          if ('serviceWorker' in navigator) {
            try {
              swRegistration = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
              swRegistration = await navigator.serviceWorker.ready;
            } catch (swErr) {
              console.warn('Service worker registration error:', swErr);
            }
          }

          const token = await getToken(messaging, { 
            vapidKey: process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY || "",
            serviceWorkerRegistration: swRegistration 
          });

          if (token) {
            const API_URL = process.env.NEXT_PUBLIC_API_URL || 'https://food-cgs4.onrender.com';
            await fetch(`${API_URL}/api/save-admin-token`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token, hotelName: storedHotel, role: 'hotel' })
            });
          }
        }
      } catch (err) {
        console.log('FCM Token registration skipped or failed:', err);
      }
    }
    registerFCMToken();

    const API_URL = process.env.NEXT_PUBLIC_API_URL || 'https://food-cgs4.onrender.com';

    // Socket.io real-time listener for hotel orders with accurate item summaries
    const socket = io(API_URL);
    socket.on('new-order', (newOrder) => {
      const rest = newOrder.restaurant || newOrder.hotelName || newOrder.restaurantName || newOrder.hotel || newOrder.brand || '';
      const hotelItems = getHotelOrderItems(newOrder, storedHotel, '');
      const orderMatchesHotel = rest.trim().toLowerCase() === storedHotel.trim().toLowerCase();

      if (orderMatchesHotel || hotelItems.length > 0) {
        const scopedOrder = {
          ...newOrder,
          items: hotelItems.length > 0 ? hotelItems : newOrder.items
        };
        setOrders(prev => [scopedOrder, ...prev]);
        setIncomingPopupOrder(scopedOrder); 
        const savedSound = localStorage.getItem('shopmatries_notification_sound') || 'bell';
        startAudioLoop(savedSound);

        // Native Web Notification showing exact Order ID, food item names, and strict catalog menu price total
        if ('Notification' in window && Notification.permission === 'granted') {
          const orderIdShort = (newOrder._id || newOrder.id || 'NEW').slice(-6);
          
          const itemSummary = scopedOrder.items?.map(i => {
            return `${i.quantity || i.qty || 1}x ${i.englishName || i.itemName || i.dishName || i.name || 'Food Item'}`;
          }).join(', ') || 'New Food Item';
          
          newNotificationHandler(`🔔 New Order #${orderIdShort} (${storedHotel})`, {
            body: `Items: ${itemSummary}`,
            icon: '/icon.png'
          });
        }
      }
    });

    function newNotificationHandler(title, options) {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.ready.then(reg => {
          reg.showNotification(title, options);
        });
      } else {
        new Notification(title, options);
      }
    }

    const pollInterval = setInterval(() => {
      fetchDashboardData(storedHotel, false);
    }, 5000);

    return () => {
      socket.disconnect();
      clearInterval(pollInterval);
      stopAudioLoop();
    };
  }, []);

  const handleDayHourChange = (day, field, value) => {
    scheduleDirtyRef.current = true;
    scheduleLockUntilRef.current = Date.now() + 20000;
    setOperatingHours(prev => ({
      ...prev,
      [day]: {
        ...prev[day],
        [field]: value
      }
    }));
  };

  const persistScheduleToBackend = async (enabledVal, hoursVal, manualOpenVal) => {
    const API_URL = process.env.NEXT_PUBLIC_API_URL || 'https://food-cgs4.onrender.com';
    const isBrandAccount =
      restaurantProfile.isBrandAccount === true ||
      localStorage.getItem('shopmatries_is_brand') === 'true' ||
      restaurantProfile.type === 'brand';

    if (!restaurantId) return true;

    const endpoint = isBrandAccount
      ? `${API_URL}/api/brands/${restaurantId}/hours`
      : `${API_URL}/api/restaurants/${restaurantId}/hours`;

    const normalizedHours = normalizeOperatingHours(hoursVal);
    const res = await fetch(endpoint, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        autoMode: Boolean(enabledVal),
        isManuallyOpen: Boolean(manualOpenVal),
        isOpen: Boolean(manualOpenVal),
        operatingHours: normalizedHours,
      }),
    });

    if (!res.ok) {
      throw new Error(`Schedule update failed (${res.status})`);
    }
    return true;
  };

  const toggleHotelStatus = async () => {
    const newStatus = !hotelStatus;
    setHotelStatus(newStatus);
    scheduleLockUntilRef.current = Date.now() + 10000;

    try {
      await persistScheduleToBackend(autoScheduleEnabled, operatingHours, newStatus);
    } catch (err) {
      console.error('Failed to update hotel open status:', err);
      // Revert state if backend call fails
      setHotelStatus(!newStatus);
    }
  };

  const handleSaveAutoSchedule = async (nextEnabled = autoScheduleEnabled) => {
    setSavingSchedule(true);
    setScheduleSavedMsg('');
    scheduleDirtyRef.current = false;
    scheduleLockUntilRef.current = Date.now() + 15000;

    try {
      const normalized = normalizeOperatingHours(operatingHours);
      setOperatingHours(normalized);
      await persistScheduleToBackend(nextEnabled, normalized, hotelStatus);
      const activeDay = normalized[todayName] || DEFAULT_OPERATING_HOURS[todayName];
      setScheduleSavedMsg(
        nextEnabled
          ? (activeDay.closed ? `Auto schedule active (${todayName}: Day Off)` : `Auto schedule saved (${todayName}: ${activeDay.open} - ${activeDay.close})`)
          : 'Auto schedule turned off'
      );
      setTimeout(() => setScheduleSavedMsg(''), 3000);
    } catch (err) {
      console.error('Failed to save automatic schedule:', err);
      scheduleDirtyRef.current = true;
      setScheduleSavedMsg('Failed to save schedule to backend');
    } finally {
      setSavingSchedule(false);
    }
  };

  const updateOrderStatus = async (orderId, newStatus) => {
    try {
      const API_URL = process.env.NEXT_PUBLIC_API_URL || 'https://food-cgs4.onrender.com';
      await fetch(`${API_URL}/api/orders/${orderId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus })
      });
      
      stopAudioLoop();
      setIncomingPopupOrder(null); 

      setOrders(prev => prev.map(o => (o._id === orderId || o.id === orderId) ? { ...o, status: newStatus } : o));
    } catch (err) {
      console.error('Failed to update order status:', err);
    }
  };

  const toggleItemAvailability = async (itemId) => {
    // Optimistically update local menu items state immediately for snappy UI response
    setMenuItems(prev => prev.map(item => {
      if (item._id === itemId) {
        const updatedAvailability = !item.isAvailable;
        
        const API_URL = process.env.NEXT_PUBLIC_API_URL || 'https://food-cgs4.onrender.com';
        fetch(`${API_URL}/api/foods/${itemId}/availability`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isAvailable: updatedAvailability })
        }).catch(err => {
          console.error('Failed to sync item availability:', err);
        });

        return { ...item, isAvailable: updatedAvailability };
      }
      return item;
    }));
  };

  const handleSoundChange = (e) => {
    const soundChoice = e.target.value;
    setNotificationSound(soundChoice);
    localStorage.setItem('shopmatries_notification_sound', soundChoice);
    playSingleAlert(soundChoice);
  };

  if (loading) {
    return (
      <div className="flex justify-center items-center h-64">
        <p className="text-xs font-bold text-slate-500 animate-pulse">Loading {hotelName} Dashboard...</p>
      </div>
    );
  }

  const filteredMenuItems = menuItems.filter(item =>
    item.name.toLowerCase().includes(menuSearchQuery.toLowerCase())
  );

  const totalRevenue = orders.reduce((sum, order) => {
    return sum + calculateFoodOnlyTotal(order, menuItems, hotelName, restaurantId);
  }, 0);

  return (
    <div 
      onClick={() => {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (AudioContextClass) {
          const tempCtx = new AudioContextClass();
          if (tempCtx.state === 'suspended') tempCtx.resume();
        }
      }}
      className="max-w-md mx-auto space-y-4 pb-10 relative"
    >
      
      {/* INCOMING ORDER POPUP ALERT MODAL WITH ORIGINAL MENU PRICES */}
      {incomingPopupOrder && (() => {
        const popupItems = getHotelOrderItems(incomingPopupOrder, hotelName, restaurantId);
        const displayPopupItems = popupItems.length > 0 ? popupItems : (incomingPopupOrder.items || []);

        return (
          <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-fadeIn">
            <div className="bg-white border-2 border-orange-500 rounded-3xl p-5 max-w-sm w-full space-y-4 shadow-2xl text-center">
              <div className="w-14 h-14 bg-orange-100 text-orange-600 rounded-full flex items-center justify-center mx-auto text-2xl font-black animate-bounce shadow-inner">
                🔔
              </div>
              <div>
                <span className="text-[10px] font-black uppercase text-red-600 bg-red-50 px-2 py-0.5 rounded-full border border-red-200">
                  New Order Received!
                </span>
                <h3 className="text-base font-black text-slate-950 mt-1">
                  Order #{(incomingPopupOrder._id || incomingPopupOrder.id || '').slice(-6)}
                </h3>
                <p className="text-[11px] text-slate-500 font-bold mt-0.5">
                  Customer: {incomingPopupOrder.customerName || 'Guest'} ({incomingPopupOrder.phone || 'No Phone'})
                </p>
                <p className="text-[10px] text-slate-400 font-mono mt-0.5">
                  Placed At: {incomingPopupOrder.createdAt ? new Date(incomingPopupOrder.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true }) : 'Just now'}
                </p>
              </div>

              <div className="bg-orange-50/70 border border-orange-200 rounded-2xl p-3 text-left space-y-1.5 max-h-40 overflow-y-auto">
                <p className="text-[10px] font-black uppercase text-orange-800 border-b border-orange-200 pb-1">Ordered Items & Original Menu Prices</p>
                {displayPopupItems.map((item, idx) => {
                  const foodId = String(item.foodItem || item.id || '');
                  const itemName = (item.name || item.englishName || '').trim().toLowerCase();
                  const catalogItem = menuItems.find(m => 
                    String(m._id) === foodId || (itemName && m.name.trim().toLowerCase() === itemName)
                  );
                  const itemPrice = catalogItem ? catalogItem.price : (item.basePrice || item.price || 0);
                  const itemQty = item.quantity || item.qty || 1;
                  return (
                    <div key={idx} className="flex justify-between items-center text-xs text-slate-800 font-bold">
                      <span>{itemQty}x {item.englishName || item.itemName || item.dishName || item.name || 'Food Item'}</span>
                      <span className="font-mono text-orange-600">₹{itemPrice} each (Total: ₹{itemPrice * itemQty})</span>
                    </div>
                  );
                })}
                <div className="pt-2 border-t border-orange-200 flex justify-between items-center text-xs font-black">
                  <span className="text-slate-900">Menu Food Total:</span>
                  <span className="text-orange-600 font-mono">₹{calculateFoodOnlyTotal(incomingPopupOrder, menuItems, hotelName, restaurantId)}</span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-2">
                <button
                  onClick={() => updateOrderStatus(incomingPopupOrder._id || incomingPopupOrder.id, 'Preparing')}
                  className="w-full bg-emerald-500 hover:bg-emerald-600 text-white font-black text-xs py-3.5 rounded-xl shadow-lg transition cursor-pointer active:scale-95"
                >
                  ✅ Accept & Prepare
                </button>
                <button
                  onClick={() => updateOrderStatus(incomingPopupOrder._id || incomingPopupOrder.id, 'Rejected')}
                  className="w-full bg-rose-500 hover:bg-rose-600 text-white font-black text-xs py-3.5 rounded-xl shadow-lg transition cursor-pointer active:scale-95"
                >
                  ❌ Reject Order
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Header & Status Banner */}
      <div className="bg-white border border-orange-100 p-4 rounded-3xl shadow-sm space-y-3">
        <div className="flex justify-between items-center">
          <div>
            <span className="text-[10px] font-black uppercase text-orange-600 tracking-wider">Hotel Control Hub</span>
            <h2 className="text-base font-black text-slate-900">{hotelName}</h2>
            <p className="text-[10px] font-bold text-slate-500 mt-0.5">
              {autoScheduleEnabled
                ? (todayHours.closed
                    ? `🕒 Auto Schedule (${todayName}): Day Off`
                    : `🕒 Auto Schedule (${todayName}): ${todayHours.open} – ${todayHours.close}`)
                : '🕒 Mode: Manual Control'}
            </p>
          </div>
          <button
            onClick={toggleHotelStatus}
            className={`px-3 py-1.5 rounded-xl text-xs font-black shadow-sm transition cursor-pointer ${hotelStatus ? 'bg-emerald-500 text-white' : 'bg-rose-500 text-white'}`}
          >
            {hotelStatus ? '🟢 Hotel Open' : '🔴 Hotel Closed'}
          </button>
        </div>
      </div>

      {error && <div className="bg-orange-50 text-orange-700 text-xs font-bold p-3 rounded-xl border border-orange-200 text-center">{error}</div>}

      {/* Tab Navigation Bar */}
      <div className="flex bg-orange-50/80 p-1 rounded-2xl border border-orange-100">
        <button
          onClick={() => setActiveTab('orders')}
          className={`flex-1 py-2 px-2 rounded-xl text-[10px] font-black uppercase transition cursor-pointer ${activeTab === 'orders' ? 'bg-orange-600 text-white shadow-sm' : 'text-slate-600 hover:text-orange-600'}`}
        >
          📦 Orders ({orders.length})
        </button>
        <button
          onClick={() => setActiveTab('control')}
          className={`flex-1 py-2 px-2 rounded-xl text-[10px] font-black uppercase transition cursor-pointer ${activeTab === 'control' ? 'bg-orange-600 text-white shadow-sm' : 'text-slate-600 hover:text-orange-600'}`}
        >
          ⚙️ Control
        </button>
        <button
          onClick={() => setActiveTab('menu')}
          className={`flex-1 py-2 px-2 rounded-xl text-[10px] font-black uppercase transition cursor-pointer ${activeTab === 'menu' ? 'bg-orange-600 text-white shadow-sm' : 'text-slate-600 hover:text-orange-600'}`}
        >
          🍱 Menu ({menuItems.length})
        </button>
        <button
          onClick={() => setActiveTab('profile')}
          className={`flex-1 py-2 px-2 rounded-xl text-[10px] font-black uppercase transition cursor-pointer ${activeTab === 'profile' ? 'bg-orange-600 text-white shadow-sm' : 'text-slate-600 hover:text-orange-600'}`}
        >
          👤 Profile
        </button>
      </div>

      {/* TAB 1: ORDERS */}
      {activeTab === 'orders' && (
        <div className="space-y-3">
          <div className="flex justify-between items-center px-1">
            <h3 className="text-xs font-black uppercase text-slate-700">📦 Live Incoming Orders ({orders.length})</h3>
            {orders.length > 0 && (
              <span className="text-[11px] font-black text-orange-600 bg-orange-50 px-2.5 py-1 rounded-lg border border-orange-200 font-mono">
                Menu Food Revenue: ₹{totalRevenue}
              </span>
            )}
          </div>

          {orders.length === 0 ? (
            <div className="bg-white border border-orange-100 rounded-2xl p-6 text-center text-slate-400 text-xs font-medium">
              No active customer orders for {hotelName} right now.
            </div>
          ) : (
            orders.map((order, idx) => {
              const currentProgress = order.progress !== undefined ? order.progress : 0;
              const currentStatusText = order.status || (currentProgress === 100 ? 'Delivered' : currentProgress === 70 ? 'Near Area' : currentProgress === 35 ? 'Picked' : 'Hub');
              const assignedRider = order.acceptedBy || order.riderName || order.deliveryPartner || null;
              const orderId = order._id || order.id || `order-${idx}`;
              const orderTimeStr = order.createdAt ? new Date(order.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true }) : 'Just now';
              const foodOnlyTotal = calculateFoodOnlyTotal(order, menuItems, hotelName, restaurantId);
              const hotelOrderItems = getHotelOrderItems(order, hotelName, restaurantId);
              const displayOrderItems = hotelOrderItems.length > 0 ? hotelOrderItems : (order.items || []);

              return (
                <div key={orderId} className="bg-white border border-orange-100 rounded-2xl p-3.5 space-y-3 shadow-xs">
                  <div className="flex justify-between items-center text-xs font-black">
                    <div>
                      <span className="text-slate-900">Order #{orderId.slice(-6)}</span>
                      <p className="text-[10px] text-slate-400 font-mono font-normal">Placed at: {orderTimeStr}</p>
                    </div>
                    <div className="text-right">
                      <span className="text-[9px] text-slate-400 uppercase block font-bold">Menu Food Total</span>
                      <span className="text-orange-600 bg-orange-50 px-2 py-0.5 rounded-md font-mono text-xs">₹{foodOnlyTotal}</span>
                    </div>
                  </div>

                  <div className="flex gap-2 pt-1">
                    <button
                      onClick={() => updateOrderStatus(orderId, 'Preparing')}
                      className="flex-1 bg-emerald-500 hover:bg-emerald-600 text-white py-1.5 rounded-xl text-[10px] font-black shadow-sm transition cursor-pointer"
                    >
                      ✅ Accept & Prepare
                    </button>
                    <button
                      onClick={() => updateOrderStatus(orderId, 'Rejected')}
                      className="flex-1 bg-rose-500 hover:bg-rose-600 text-white py-1.5 rounded-xl text-[10px] font-black shadow-sm transition cursor-pointer"
                    >
                      ❌ Reject
                    </button>
                  </div>

                  <div className="bg-orange-50/70 border border-orange-200 p-2.5 rounded-xl space-y-1">
                    <div className="flex justify-between items-center text-[10px] font-black">
                      <span className="text-slate-700 uppercase">Live Delivery: <span className="text-orange-600">{currentStatusText}</span></span>
                      <span className="text-orange-600 font-mono">{currentProgress}%</span>
                    </div>
                    <div className="w-full bg-orange-200/50 h-1.5 rounded-full overflow-hidden">
                      <div 
                        className="bg-gradient-to-r from-red-500 to-orange-500 h-full transition-all duration-500" 
                        style={{ width: `${currentProgress}%` }}
                      ></div>
                    </div>
                    {assignedRider && (
                      <p className="text-[10px] font-bold text-emerald-700 pt-0.5">🛵 Rider Assigned: {assignedRider}</p>
                    )}
                  </div>

                  <div className="text-[11px] text-slate-600 space-y-1 pt-1 border-t border-orange-100">
                    <p className="text-[10px] font-bold uppercase text-slate-400">Ordered Items & Original Menu Prices:</p>
                    {displayOrderItems.map((item, i) => {
                      const foodId = String(item.foodItem || item.id || '');
                      const itemName = (item.name || item.englishName || '').trim().toLowerCase();
                      const catalogItem = menuItems.find(m => 
                        String(m._id) === foodId || (itemName && m.name.trim().toLowerCase() === itemName)
                      );
                      const itemPrice = catalogItem ? catalogItem.price : (item.basePrice || item.price || 0);
                      const itemQty = item.quantity || item.qty || 1;
                      return (
                        <div key={i} className="flex justify-between font-bold">
                          <span>{itemQty}x {item.englishName || item.itemName || item.dishName || item.name || 'Food Item'}</span>
                          <span className="text-slate-900 font-mono">₹{itemPrice} each (₹{itemPrice * itemQty})</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* TAB 2: HOTEL CONTROL */}
      {activeTab === 'control' && (
        <div className="space-y-4">
          <div className="bg-white border border-orange-100 p-4 rounded-2xl space-y-3">
            <h3 className="text-xs font-black uppercase text-slate-700">⚙️ Store Operational Control</h3>
            <div className="flex justify-between items-center pt-2 border-t border-orange-50">
              <div>
                <p className="text-xs font-bold text-slate-800">Instant Manual Override</p>
                <p className="text-[10px] text-slate-500">Force open or close store for incoming orders</p>
              </div>
              <button
                onClick={toggleHotelStatus}
                className={`px-3 py-1.5 rounded-xl text-xs font-black transition cursor-pointer ${hotelStatus ? 'bg-emerald-500 text-white' : 'bg-rose-500 text-white'}`}
              >
                {hotelStatus ? '🟢 Open' : '🔴 Closed'}
              </button>
            </div>
          </div>

          {/* AUTOMATIC SCHEDULE CARD */}
          <div className="bg-white border border-orange-100 p-4 rounded-2xl space-y-3">
            <div className="flex justify-between items-center">
              <div>
                <h3 className="text-xs font-black uppercase text-slate-700">🕒 Automatic Schedule</h3>
                <p className="text-[10px] text-slate-500">Synced with Admin operatingHours schedule</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  const next = !autoScheduleEnabled;
                  setAutoScheduleEnabled(next);
                  handleSaveAutoSchedule(next);
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-black transition cursor-pointer ${autoScheduleEnabled ? 'bg-orange-600 text-white' : 'bg-slate-200 text-slate-700'}`}
              >
                {autoScheduleEnabled ? 'Auto ON' : 'Auto OFF'}
              </button>
            </div>

            <div className="space-y-2 pt-2 border-t border-orange-50">
              {Object.keys(operatingHours).map(day => {
                const dayData = operatingHours[day];
                return (
                  <div key={day} className="flex items-center justify-between bg-orange-50/30 p-2 rounded-xl border border-orange-100 text-[11px]">
                    <span className="font-bold w-16 text-slate-800">{day.slice(0, 3)}</span>
                    <label className="flex items-center space-x-1 text-[10px] text-slate-500 font-bold cursor-pointer">
                      <input
                        type="checkbox"
                        checked={dayData.closed}
                        onChange={(e) => handleDayHourChange(day, 'closed', e.target.checked)}
                        className="accent-orange-600 cursor-pointer"
                      />
                      <span>Closed</span>
                    </label>
                    {!dayData.closed ? (
                      <div className="flex items-center space-x-1">
                        <input
                          type="time"
                          value={dayData.open}
                          onChange={(e) => handleDayHourChange(day, 'open', e.target.value)}
                          className="bg-white border border-orange-200 rounded-lg p-1 text-[10px] font-mono font-bold"
                        />
                        <span>-</span>
                        <input
                          type="time"
                          value={dayData.close}
                          onChange={(e) => handleDayHourChange(day, 'close', e.target.value)}
                          className="bg-white border border-orange-200 rounded-lg p-1 text-[10px] font-mono font-bold"
                        />
                      </div>
                    ) : (
                      <span className="text-[10px] font-bold text-rose-600 italic">Day Off</span>
                    )}
                  </div>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => handleSaveAutoSchedule(autoScheduleEnabled)}
              disabled={savingSchedule}
              className="w-full bg-orange-600 hover:bg-orange-700 text-white font-black text-xs py-2.5 rounded-xl shadow-sm transition cursor-pointer disabled:opacity-60"
            >
              {savingSchedule ? 'Saving Schedule...' : 'Save Automatic Schedule'}
            </button>

            {scheduleSavedMsg && (
              <p className="text-[11px] font-bold text-emerald-700 text-center">{scheduleSavedMsg}</p>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: MENU ITEMS */}
      {activeTab === 'menu' && (
        <div className="space-y-3">
          <div className="flex justify-between items-center px-1">
            <h3 className="text-xs font-black uppercase text-slate-700">🍱 Menu Item Availability Controls</h3>
          </div>

          <div className="relative">
            <input
              type="text"
              placeholder="Search food items by name..."
              value={menuSearchQuery}
              onChange={(e) => setMenuSearchQuery(e.target.value)}
              className="w-full bg-white border border-orange-200 text-xs font-bold text-slate-800 p-3 rounded-2xl shadow-xs focus:outline-none focus:border-orange-500"
            />
            {menuSearchQuery && (
              <button
                onClick={() => setMenuSearchQuery('')}
                className="absolute right-3 top-3 text-xs font-bold text-slate-400 hover:text-slate-600"
              >
                Clear
              </button>
            )}
          </div>

          {filteredMenuItems.length === 0 ? (
            <div className="bg-white border border-orange-100 rounded-2xl p-6 text-center text-slate-400 text-xs font-medium">
              {menuItems.length === 0 ? `No food items found in catalog for ${hotelName}.` : 'No matching food items found.'}
            </div>
          ) : (
            filteredMenuItems.map((item) => (
              <div key={item._id} className="bg-white border border-orange-100 rounded-2xl p-3 flex justify-between items-center shadow-xs">
                <div className="space-y-0.5">
                  <h4 className="text-xs font-black text-slate-900">{item.name}</h4>
                  <p className="text-[10px] text-slate-500">Menu Price: ₹{item.price}</p>
                </div>
                <button
                  onClick={() => toggleItemAvailability(item._id)}
                  className={`px-3 py-1.5 rounded-xl text-[10px] font-black transition cursor-pointer ${item.isAvailable ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700 border border-rose-200'}`}
                >
                  {item.isAvailable ? '🟢 Serving' : '🔴 Closed'}
                </button>
              </div>
            ))
          )}
        </div>
      )}

      {/* TAB 4: PROFILE & SOUND SETTINGS */}
      {activeTab === 'profile' && (
        <div className="space-y-4">
          <div className="bg-white border border-orange-100 p-4 rounded-2xl space-y-3">
            <h3 className="text-xs font-black uppercase text-slate-700">👤 Hotel Partner Profile</h3>
            <div className="space-y-2 text-xs text-slate-700 pt-1">
              <div className="flex justify-between border-b border-orange-50 pb-2">
                <span className="font-bold text-slate-500">Hotel Name:</span>
                <span className="font-black text-slate-900">{hotelName}</span>
              </div>
              <div className="flex justify-between border-b border-orange-50 pb-2">
                <span className="font-bold text-slate-500">Restaurant ID:</span>
                <span className="font-mono text-[10px] text-slate-800">{restaurantId || 'Synced'}</span>
              </div>
              <div className="flex justify-between border-b border-orange-50 pb-2">
                <span className="font-bold text-slate-500">City / Location:</span>
                <span className="font-black text-slate-900">{restaurantProfile.city || 'Shivamogga'}</span>
              </div>
              <div className="flex justify-between pb-1">
                <span className="font-bold text-slate-500">Account Status:</span>
                <span className="text-emerald-600 font-black">Active Partner</span>
              </div>
            </div>
          </div>

          <div className="bg-white border border-orange-100 p-4 rounded-2xl space-y-3">
            <h3 className="text-xs font-black uppercase text-slate-700">🔔 Incoming Order Alert Sound Settings</h3>
            <p className="text-[10px] text-slate-500">Choose the notification chime played when a customer places a new order.</p>
            <div className="flex items-center space-x-3 pt-1">
              <select
                value={notificationSound}
                onChange={handleSoundChange}
                className="flex-1 bg-orange-50 border border-orange-200 text-xs font-bold text-slate-800 p-2.5 rounded-xl focus:outline-none"
              >
                <option value="bell">🔔 Classic Bell</option>
                <option value="chime">🎶 Digital Chime</option>
                <option value="siren">🚨 Loud Alert</option>
              </select>
              <button
                onClick={() => playSingleAlert(notificationSound)}
                className="bg-orange-600 text-white px-4 py-2.5 rounded-xl text-xs font-black shadow-sm cursor-pointer hover:bg-orange-700"
              >
                Test Sound
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}