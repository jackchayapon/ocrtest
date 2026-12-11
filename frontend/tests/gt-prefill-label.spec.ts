import {expect,test} from '@playwright/test';
import {prefillModels,prefillNotice} from '../lib/gt-prefill';

const stored={det_endpoint:'/api/v1/text-detection-batches?version=6&model=thai_ft_v1',rec_endpoint:'/api/v1/text-recognition-batches?version=5&model=thai_ft_v6'};

test('the GT draft notice names the models stored for the case, not a fixed label',()=>{
 expect(prefillModels(stored)).toBe('DET v6 (thai_ft_v1) + REC v5 (thai_ft_v6)');
 expect(prefillNotice({...stored,status:'ready'})).toBe('เติม GT ฉบับร่างจาก Custom DET v6 (thai_ft_v1) + REC v5 (thai_ft_v6) แล้ว กรุณาตรวจและแก้ไขก่อนยืนยันคำนวณ');
 expect(prefillNotice({...stored,status:'partial'})).toContain('DET v6 (thai_ft_v1)');
 // Another stored pair is named as stored; the order of query parameters does not matter.
 expect(prefillModels({det_endpoint:'/api/v1/text-detection-batches?model=thai_ft_v2&version=6',rec_endpoint:'/api/v1/text-recognition-batches?version=6&model=thai_ft_v1'})).toBe('DET v6 (thai_ft_v2) + REC v6 (thai_ft_v1)');
});

test('records without readable endpoints get no model names rather than a guess',()=>{
 for(const prefill of [null,undefined,{},{det_endpoint:stored.det_endpoint},{...stored,rec_endpoint:'/api/v1/text-recognition-batches?version=5'},{det_endpoint:42,rec_endpoint:stored.rec_endpoint}]){
  expect(prefillModels(prefill as never)).toBeNull();
 }
 const notice=prefillNotice({status:'ready'});
 expect(notice).toBe('เติม GT ฉบับร่างจาก OCR ช่วยร่าง แล้ว กรุณาตรวจและแก้ไขก่อนยืนยันคำนวณ');
 expect(notice).not.toMatch(/thai_ft|DET v|REC v/);
});

test('a draft that produced no text keeps the manual-entry notice',()=>{
 for(const status of ['unavailable','pending'])expect(prefillNotice({...stored,status})).toBe('ยังไม่มีข้อความตั้งต้นจาก OCR กรุณากรอก GT ด้วยตนเอง');
});
