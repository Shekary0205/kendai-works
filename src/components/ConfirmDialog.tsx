import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { useAnimatedModal } from '../hooks/useAnimatedModal';

interface ConfirmDialogProps {
  isOpen: boolean;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  isOpen,
  title,
  message,
  confirmText = '確認',
  cancelText = 'キャンセル',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { render, closing, requestClose } = useAnimatedModal(isOpen, onCancel);
  if (!render) return null;

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 ${closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
      onClick={requestClose}
    >
      <div
        className={`bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 ${closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center mb-4">
          <div className="w-10 h-10 bg-orange-100 rounded-full flex items-center justify-center mr-3">
            <AlertTriangle className="w-5 h-5 text-orange-600" />
          </div>
          <h3 className="text-gray-900">{title}</h3>
        </div>
        
        <p className="text-gray-600 mb-6">{message}</p>
        
        <div className="flex gap-3">
          <button
            onClick={onCancel}
            className="flex-1 px-4 py-3 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
          >
            {cancelText}
          </button>
          <button
            onClick={onConfirm}
            className="flex-1 px-4 py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg"
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}